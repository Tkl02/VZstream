use std::{
    collections::VecDeque,
    io::{self, BufRead, Write},
    thread,
    time::{Duration, Instant},
};

use crate::{CaptureItem, Result, sources};
use wasapi::{
    AudioCaptureClient, AudioClient, Direction, SampleType, StreamMode, WaveFormat, initialize_mta,
};

const SAMPLE_RATE: u32 = 48_000;
const CHANNELS: usize = 2;
const PACKET_BYTES: usize = (SAMPLE_RATE / 100) as usize * CHANNELS * size_of::<i16>();
const TICK: Duration = Duration::from_millis(10);
const RETRY: Duration = Duration::from_millis(250);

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

    // WASAPI includes every tab and window in the owner's process tree.
    // Keep the same client when other windows open or close.
    let mut stdout = io::stdout().lock();
    let mut unavailable = false;
    loop {
        if window.process_id()? != pid {
            return Err("O processo da janela mudou.".into());
        }
        if let Ok(mut client) = Input::open(pid) {
            eprintln!("AUDIO ready");
            unavailable = false;
            let mut next_tick = Instant::now();
            loop {
                let mut packet = [0; PACKET_BYTES];
                if client.read(&mut packet).is_err() {
                    break;
                }
                if window.process_id()? != pid {
                    return Err("O processo da janela mudou.".into());
                }
                stdout.write_all(&packet)?;
                stdout.flush()?;
                let now = Instant::now();
                next_tick = (next_tick + TICK).max(now);
                thread::sleep(next_tick.saturating_duration_since(now));
            }
        }
        if !unavailable {
            eprintln!("AUDIO unavailable");
            unavailable = true;
        }
        thread::sleep(RETRY);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn monitor_cannot_open_an_audio_client() {
        assert!(capture("m:1234").is_err());
    }
}
