use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{self, BufRead, Write},
    thread,
    time::{Duration, Instant},
};

use wasapi::{
    AudioCaptureClient, AudioClient, DeviceEnumerator, Direction, SampleType, SessionState,
    StreamMode, WaveFormat, initialize_mta,
};
use windows::Win32::{
    Foundation::CloseHandle,
    System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    },
};

use crate::{CaptureItem, Result, sources};

const SAMPLE_RATE: u32 = 48_000;
const CHANNELS: usize = 2;
const SAMPLES: usize = (SAMPLE_RATE / 100) as usize * CHANNELS;
const PACKET_BYTES: usize = SAMPLES * size_of::<i16>();
const TICK: Duration = Duration::from_millis(10);
const RESCAN: Duration = Duration::from_millis(250);

struct Process {
    parent: u32,
    name: String,
}

fn processes() -> Result<HashMap<u32, Process>> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)? };
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut result = HashMap::new();
    let first = unsafe { Process32FirstW(snapshot, &mut entry) };
    if first.is_ok() {
        loop {
            let end = entry
                .szExeFile
                .iter()
                .position(|&unit| unit == 0)
                .unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..end]).to_ascii_lowercase();
            result.insert(
                entry.th32ProcessID,
                Process {
                    parent: entry.th32ParentProcessID,
                    name,
                },
            );
            if unsafe { Process32NextW(snapshot, &mut entry) }.is_err() {
                break;
            }
        }
    }
    let _ = unsafe { CloseHandle(snapshot) };
    first?;
    Ok(result)
}

fn ancestors(tree: &HashMap<u32, Process>, pid: u32) -> impl Iterator<Item = u32> + '_ {
    std::iter::successors(Some(pid), move |id| {
        let parent = tree.get(id)?.parent;
        (parent != *id && parent != 0 && tree.contains_key(&parent)).then_some(parent)
    })
    .take(128)
}

fn app_root(tree: &HashMap<u32, Process>, pid: u32) -> u32 {
    let Some(process) = tree.get(&pid) else {
        return pid;
    };
    ancestors(tree, pid)
        .take_while(|id| tree.get(id).is_some_and(|entry| entry.name == process.name))
        .last()
        .unwrap_or(pid)
}

fn is_discord(name: &str) -> bool {
    matches!(
        name,
        "discord.exe"
            | "discordptb.exe"
            | "discordcanary.exe"
            | "discorddevelopment.exe"
            | "discordapp.exe"
    )
}

fn render_sessions(devices: &DeviceEnumerator) -> Result<HashSet<u32>> {
    let devices = devices.get_device_collection(Direction::Render)?;
    let mut ids = HashSet::new();
    for index in 0..devices.get_nbr_devices()? {
        let sessions = devices
            .get_device_at_index(index)
            .and_then(|device| device.get_iaudiosessionmanager())
            .and_then(|manager| manager.get_audiosessionenumerator());
        let Ok(sessions) = sessions else { continue };
        let Ok(count) = sessions.get_count() else {
            continue;
        };
        for index in 0..count {
            let Ok(session) = sessions.get_session(index) else {
                continue;
            };
            if session.get_state().ok() == Some(SessionState::Active)
                && let Ok(pid) = session.get_process_id()
                && pid != 0
            {
                ids.insert(pid);
            }
        }
    }
    Ok(ids)
}

fn desktop_targets(tree: &HashMap<u32, Process>, active: HashSet<u32>, owner: u32) -> HashSet<u32> {
    let blocked: HashSet<_> = tree
        .iter()
        .filter_map(|(&pid, process)| {
            (is_discord(&process.name) || process.name == "dstream.exe" || pid == owner)
                .then_some(pid)
        })
        .collect();

    // A loopback client includes descendants, so reject both ancestors and descendants of blocked PIDs.
    let contains_blocked: HashSet<_> = blocked
        .iter()
        .flat_map(|&pid| ancestors(tree, pid))
        .collect();
    let safe = |pid| {
        tree.contains_key(&pid)
            && !contains_blocked.contains(&pid)
            && !ancestors(tree, pid).any(|id| blocked.contains(&id))
    };
    let mut targets = HashSet::new();
    for pid in active.into_iter().filter(|&pid| safe(pid)) {
        let root = app_root(tree, pid);
        targets.insert(if safe(root) { root } else { pid });
    }
    targets
        .iter()
        .copied()
        .filter(|&pid| {
            !ancestors(tree, pid)
                .skip(1)
                .any(|parent| targets.contains(&parent))
        })
        .collect()
}

struct Input {
    client: AudioClient,
    capture: AudioCaptureClient,
    samples: VecDeque<u8>,
}

impl Input {
    fn open(pid: u32) -> Result<Self> {
        let format = WaveFormat::new(
            16,
            16,
            SampleType::Int,
            SAMPLE_RATE as usize,
            CHANNELS as usize,
            None,
        );
        let mut client = AudioClient::new_application_loopback_client(pid, true)?;
        let mode = StreamMode::PollingShared {
            autoconvert: true,
            buffer_duration_hns: 0,
        };
        client.initialize_client(&format, Direction::Capture, mode, None)?;
        let capture = client.get_audiocaptureclient()?;
        client.start_stream()?;
        Ok(Self {
            client,
            capture,
            samples: VecDeque::with_capacity(PACKET_BYTES * 4),
        })
    }

    fn mix(&mut self, sum: &mut [i32; SAMPLES]) -> Result<()> {
        for _ in 0..16 {
            if self.capture.get_next_packet_size()?.unwrap_or(0) == 0 {
                break;
            }
            self.capture.read_from_device_to_deque(&mut self.samples)?;
        }
        let excess = self.samples.len().saturating_sub(PACKET_BYTES * 3);
        self.samples.drain(..excess);
        if self.samples.len() >= PACKET_BYTES {
            for sample in sum {
                let lo = self.samples.pop_front().expect("complete audio packet");
                let hi = self.samples.pop_front().expect("complete audio packet");
                *sample += i32::from(i16::from_le_bytes([lo, hi]));
            }
        }
        Ok(())
    }
}

impl Drop for Input {
    fn drop(&mut self) {
        let _ = self.client.stop_stream();
    }
}

pub fn capture(id: &str, owner: u32) -> Result<()> {
    let (_, source) = sources()?
        .into_iter()
        .find(|(source, _)| source.id == id)
        .ok_or("A fonte de áudio não está mais disponível.")?;
    let application = match source {
        CaptureItem::Monitor(_) => None,
        CaptureItem::Window(window) => {
            let pid = window.process_id()?;
            Some(app_root(&processes()?, pid))
        }
    };

    initialize_mta().ok()?;
    let devices = if application.is_none() {
        Some(DeviceEnumerator::new()?)
    } else {
        None
    };
    // The parent owns this process. Closing its command pipe ends capture even if WASAPI is idle.
    thread::spawn(|| {
        let _ = io::stdin().lock().read_line(&mut String::new());
        std::process::exit(0);
    });

    let mut inputs = HashMap::<u32, Input>::new();
    if let Some(pid) = application {
        inputs.insert(pid, Input::open(pid)?);
    }
    let mut next_tick = Instant::now();
    let mut next_scan = next_tick;
    let mut packet = [0; PACKET_BYTES];
    let mut stdout = io::stdout().lock();
    eprintln!("AUDIO ready");
    loop {
        let now = Instant::now();
        if now >= next_scan {
            next_scan = now + RESCAN;
            let targets = if let Some(devices) = &devices {
                // When discovery fails, leave the stream silent until the filtered sources are known.
                processes()
                    .and_then(|tree| Ok(desktop_targets(&tree, render_sessions(devices)?, owner)))
                    .unwrap_or_default()
            } else {
                application.into_iter().collect()
            };
            inputs.retain(|pid, _| targets.contains(pid));
            for pid in targets {
                if let std::collections::hash_map::Entry::Vacant(entry) = inputs.entry(pid)
                    && let Ok(input) = Input::open(pid)
                {
                    entry.insert(input);
                }
            }
        }

        let mut sum = [0; SAMPLES];
        inputs.retain(|_, input| input.mix(&mut sum).is_ok());
        for (sample, bytes) in sum.into_iter().zip(packet.chunks_exact_mut(2)) {
            let sample = sample.clamp(i32::from(i16::MIN), i32::from(i16::MAX)) as i16;
            bytes.copy_from_slice(&sample.to_le_bytes());
        }
        stdout.write_all(&packet)?;
        stdout.flush()?;
        let now = Instant::now();
        next_tick = (next_tick + TICK).max(now);
        thread::sleep(next_tick.saturating_duration_since(now));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_audio_omits_discord_trees_and_shared_ancestors() {
        let tree = [
            (10, 0, "explorer.exe"),
            (11, 10, "discord.exe"),
            (12, 11, "audio-child.exe"),
            (13, 10, "chrome.exe"),
            (14, 13, "chrome.exe"),
            (15, 10, "discordcanary.exe"),
            (16, 10, "electron.exe"),
            (17, 16, "electron.exe"),
        ]
        .into_iter()
        .map(|(pid, parent, name)| {
            (
                pid,
                Process {
                    parent,
                    name: name.into(),
                },
            )
        })
        .collect();

        assert_eq!(app_root(&tree, 14), 13);
        assert_eq!(
            desktop_targets(&tree, HashSet::from([0, 10, 12, 13, 14, 15, 17, 999]), 16),
            HashSet::from([13]),
        );
    }
}
