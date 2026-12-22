use std::{
    collections::{HashMap, VecDeque},
    io::{self, BufRead, Write},
    thread,
    time::{Duration, Instant},
};

use wasapi::{
    AudioCaptureClient, AudioClient, Direction, SampleType, StreamMode, WaveFormat, initialize_mta,
};
use windows::Win32::{
    Foundation::{CloseHandle, ERROR_NO_MORE_FILES},
    System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    },
};
use windows_capture::window::Window;

use crate::{CaptureItem, Result, sources};

const SAMPLE_RATE: u32 = 48_000;
const CHANNELS: usize = 2;
const PACKET_BYTES: usize = (SAMPLE_RATE / 100) as usize * CHANNELS * size_of::<i16>();
const TICK: Duration = Duration::from_millis(10);
const RESCAN: Duration = Duration::from_millis(50);

fn parents() -> Result<HashMap<u32, u32>> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)? };
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut result = HashMap::new();
    let mut step = unsafe { Process32FirstW(snapshot, &mut entry) };
    while step.is_ok() {
        result.insert(entry.th32ProcessID, entry.th32ParentProcessID);
        step = unsafe { Process32NextW(snapshot, &mut entry) };
    }
    unsafe { CloseHandle(snapshot)? };
    if let Err(error) = step
        && error.code() != ERROR_NO_MORE_FILES.to_hresult()
    {
        return Err(error.into());
    }
    Ok(result)
}

fn included(tree: &HashMap<u32, u32>, root: u32, mut pid: u32) -> bool {
    for _ in 0..128 {
        if pid == root {
            return true;
        }
        match tree.get(&pid) {
            Some(&parent) if parent != 0 && parent != pid => pid = parent,
            _ => return false,
        }
    }
    true // A malformed ancestry cannot establish isolation.
}

fn exclusive(
    tree: &HashMap<u32, u32>,
    target: (usize, u32),
    windows: &[(usize, u32)],
) -> Result<bool> {
    if !tree.contains_key(&target.1) || !windows.contains(&target) {
        return Err("A janela de áudio não está disponível.".into());
    }
    Ok(!windows
        .iter()
        .any(|&(hwnd, pid)| hwnd != target.0 && included(tree, target.1, pid)))
}

fn check_window(window: &Window, pid: u32) -> Result<bool> {
    // WASAPI follows the selected PID and its children. Never widen to an ancestor
    // just because it has the same executable name (e.g. two browser instances).
    let windows = Window::enumerate()?
        .into_iter()
        .map(|w| Ok((w.as_raw_hwnd() as usize, w.process_id()?)))
        .collect::<Result<Vec<_>>>()?;
    let tree = parents()?;
    exclusive(&tree, (window.as_raw_hwnd() as usize, pid), &windows)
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
            CHANNELS,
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

    fn read(&mut self, packet: &mut [u8; PACKET_BYTES]) -> Result<()> {
        for _ in 0..16 {
            if self.capture.get_next_packet_size()?.unwrap_or(0) == 0 {
                break;
            }
            self.capture.read_from_device_to_deque(&mut self.samples)?;
        }
        let excess = self.samples.len().saturating_sub(PACKET_BYTES * 3);
        self.samples.drain(..excess);
        if self.samples.len() >= PACKET_BYTES {
            for (byte, sample) in packet.iter_mut().zip(self.samples.drain(..PACKET_BYTES)) {
                *byte = sample;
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

pub fn capture(id: &str) -> Result<()> {
    if !id.starts_with("w:") {
        return Err("Monitores transmitem somente vídeo.".into());
    }
    let (_, CaptureItem::Window(window)) = sources()?
        .into_iter()
        .find(|(source, _)| source.id == id)
        .ok_or("A janela de áudio não está mais disponível.")?
    else {
        return Err("A fonte de áudio deve ser uma janela.".into());
    };
    let pid = window.process_id()?;
    initialize_mta().ok()?;
    thread::spawn(|| {
        let _ = io::stdin().lock().read_line(&mut String::new());
        std::process::exit(0);
    });

    let mut input: Option<Input> = None;
    let mut next_tick = Instant::now();
    let mut next_scan = next_tick;
    let mut status = "";
    let mut stdout = io::stdout().lock();
    // Each packet must pass another window check before release. Drop queued
    // samples and the loopback client together whenever the window is ambiguous.
    let mut pending = VecDeque::new();
    loop {
        let now = Instant::now();
        let mut packet = [0; PACKET_BYTES];
        if let Some(client) = input.as_mut() {
            if client.read(&mut packet).is_ok() {
                pending.push_back((now, packet));
            } else {
                input = None;
                pending.clear();
                next_scan = now;
            }
        }
        if now >= next_scan {
            next_scan = now + RESCAN;
            let state = match check_window(&window, pid) {
                Ok(true) => {
                    if input.is_none() {
                        input = Input::open(pid).ok();
                    }
                    if input.is_some() {
                        "ready"
                    } else {
                        "unavailable"
                    }
                }
                Ok(false) => "shared",
                Err(_) => "unavailable",
            };
            if state != "ready" {
                input = None;
                pending.clear();
                next_scan = now + Duration::from_millis(250);
            }
            if status != state {
                status = state;
                eprintln!("AUDIO {status}");
            }
        }
        if input.is_none() {
            thread::sleep(next_scan.saturating_duration_since(Instant::now()));
            next_tick = Instant::now();
            continue;
        }
        if pending
            .front()
            .is_some_and(|(at, _)| now.duration_since(*at) >= RESCAN)
        {
            let (_, output) = pending.pop_front().unwrap();
            stdout.write_all(&output)?;
            stdout.flush()?;
        }
        let now = Instant::now();
        next_tick = (next_tick + TICK).max(now);
        thread::sleep(next_tick.saturating_duration_since(now));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn monitor_cannot_open_an_audio_client() {
        assert!(capture("m:1234").is_err());
    }

    #[test]
    fn independent_windows_and_background_tab_processes_are_allowed() {
        let tree = HashMap::from([(1, 0), (2, 1), (3, 2), (4, 2), (5, 1)]);
        assert!(exclusive(&tree, (10, 2), &[(10, 2), (11, 5), (12, 1)]).unwrap());
    }

    #[test]
    fn reject_other_windows_in_the_captured_tree_and_stale_handles() {
        let tree = HashMap::from([(1, 0), (2, 1), (3, 2), (4, 3)]);
        for second in [(11, 2), (11, 3), (11, 4)] {
            assert!(!exclusive(&tree, (10, 2), &[(10, 2), second]).unwrap());
        }
        assert!(exclusive(&tree, (10, 2), &[(10, 1)]).is_err());
        assert!(exclusive(&tree, (10, 2), &[]).is_err());
        assert!(exclusive(&tree, (10, 5), &[(10, 5)]).is_err());
    }
}
