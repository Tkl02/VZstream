mod audio;

use fast_image_resize::{
    FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer,
    images::{Image, ImageRef},
};
use serde::Serialize;
use std::{
    env,
    error::Error,
    io::{self, BufRead, BufWriter, Write},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU32, Ordering::Relaxed},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use windows::{
    Graphics::Capture::{GraphicsCaptureAccess, GraphicsCaptureAccessKind},
    Security::Authorization::AppCapabilityAccess::AppCapabilityAccessStatus,
    Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
};
use windows_capture::{
    capture::{Context, GraphicsCaptureApiHandler},
    frame::Frame,
    graphics_capture_api::InternalCaptureControl,
    monitor::Monitor,
    settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        GraphicsCaptureItemType, MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    },
    window::Window,
};
use yuv::{
    BufferStoreMut, YuvConversionMode, YuvPlanarImageMut, YuvRange, YuvStandardMatrix,
    bgra_to_yuv420,
};

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;

#[derive(Serialize)]
struct Source {
    id: String,
    kind: &'static str,
    name: String,
}

enum CaptureItem {
    Monitor(Monitor),
    Window(Window),
}

impl TryFrom<CaptureItem> for GraphicsCaptureItemType {
    type Error = Box<dyn Error + Send + Sync>;

    fn try_from(value: CaptureItem) -> Result<Self> {
        Ok(match value {
            CaptureItem::Monitor(monitor) => monitor.try_into()?,
            CaptureItem::Window(window) => window.try_into()?,
        })
    }
}

fn sources() -> Result<Vec<(Source, CaptureItem)>> {
    let mut sources = Vec::new();
    for (index, monitor) in Monitor::enumerate()?.into_iter().enumerate() {
        let name = match (monitor.width(), monitor.height()) {
            (Ok(width), Ok(height)) => format!("Monitor {} · {width} × {height}", index + 1),
            _ => format!("Monitor {}", index + 1),
        };
        let id = format!("m:{:x}", monitor.as_raw_hmonitor() as usize);
        sources.push((
            Source {
                id,
                kind: "monitor",
                name,
            },
            CaptureItem::Monitor(monitor),
        ));
    }
    for window in Window::enumerate()? {
        let Ok(name) = window.title() else { continue };
        if name.trim().is_empty() {
            continue;
        }
        let Ok(pid) = window.process_id() else {
            continue;
        };
        let id = format!("w:{pid}:{:x}", window.as_raw_hwnd() as usize);
        sources.push((
            Source {
                id,
                kind: "window",
                name,
            },
            CaptureItem::Window(window),
        ));
    }
    Ok(sources)
}

#[derive(Clone, Copy)]
struct Profile {
    height: u32,
    fps: u32,
}

impl Profile {
    fn from_fields(height: &str, fps: &str) -> Option<Self> {
        let height = height.parse().ok()?;
        let fps = fps.parse().ok()?;
        (matches!(height, 480 | 720 | 1080 | 1440) && matches!(fps, 30 | 60))
            .then_some(Self { height, fps })
    }

    fn pack(self) -> u32 {
        (self.height << 8) | self.fps
    }

    fn unpack(value: u32) -> Self {
        Self {
            height: value >> 8,
            fps: value & 255,
        }
    }

    fn dimensions(self, width: u32, height: u32) -> (u32, u32) {
        let max_width = match self.height {
            480 => 854,
            720 => 1280,
            1080 => 1920,
            _ => 2560,
        };
        let even = |axis: u32| (axis & !1).max(2);
        let (width, height) = (u64::from(width), u64::from(height));
        let width_limit = width.min(max_width);
        let height_limit = height.min(u64::from(self.height));
        if width * height_limit <= height * width_limit {
            (
                even((width * height_limit / height) as u32),
                even(height_limit as u32),
            )
        } else {
            (
                even(width_limit as u32),
                even((height * width_limit / width) as u32),
            )
        }
    }
}

struct Control {
    profile: AtomicU32,
    requested: AtomicBool,
    sent_height: AtomicU32,
}

struct Capture {
    control: Arc<Control>,
    output: BufWriter<io::Stdout>,
    padding: Vec<u8>,
    planar: Vec<u8>,
    resize: Resizer,
    scaled: Option<Image<'static>>,
    next_frame: Instant,
    previous_profile: u32,
}

impl GraphicsCaptureApiHandler for Capture {
    type Flags = Arc<Control>;
    type Error = Box<dyn Error + Send + Sync>;

    fn new(ctx: Context<Self::Flags>) -> Result<Self> {
        Ok(Self {
            control: ctx.flags,
            output: BufWriter::new(io::stdout()),
            padding: Vec::new(),
            planar: Vec::new(),
            resize: Resizer::new(),
            scaled: None,
            next_frame: Instant::now(),
            previous_profile: 0,
        })
    }

    fn on_frame_arrived(&mut self, frame: &mut Frame, _: InternalCaptureControl) -> Result<()> {
        let source = (frame.width(), frame.height());
        if source.0 < 2 || source.1 < 2 {
            return Ok(());
        }

        let now = Instant::now();
        let packed = self.control.profile.load(Relaxed);
        if (packed == self.previous_profile && now < self.next_frame)
            || !self.control.requested.swap(false, Relaxed)
        {
            return Ok(());
        }

        let profile = Profile::unpack(packed);
        let interval = Duration::from_nanos(1_000_000_000 / u64::from(profile.fps));
        self.next_frame = if packed != self.previous_profile || self.next_frame + interval < now {
            now + interval
        } else {
            self.next_frame + interval
        };
        self.previous_profile = packed;

        let (width, height) = profile.dimensions(source.0, source.1);
        let mut buffer = frame.buffer()?;
        let (pixels, stride) = if (width, height) == source {
            let stride = buffer.row_pitch();
            (&*buffer.as_raw_buffer(), stride)
        } else {
            let raw = buffer.as_nopadding_buffer(&mut self.padding);
            let image = ImageRef::new(source.0, source.1, raw, PixelType::U8x4)?;
            if self
                .scaled
                .as_ref()
                .is_none_or(|image| image.width() != width || image.height() != height)
            {
                self.scaled = Some(Image::new(width, height, PixelType::U8x4));
            }
            let scaled = self.scaled.as_mut().expect("image prepared");
            let options = ResizeOptions::new()
                .resize_alg(ResizeAlg::Convolution(FilterType::CatmullRom))
                .use_alpha(false);
            self.resize.resize(&image, scaled, &options)?;
            (scaled.buffer(), width * 4)
        };

        let luma = (width * height) as usize;
        self.planar.resize(luma + luma / 2, 0);
        let (y, uv) = self.planar.split_at_mut(luma);
        let (u, v) = uv.split_at_mut(luma / 4);
        let mut planes = YuvPlanarImageMut {
            y_plane: BufferStoreMut::Borrowed(y),
            y_stride: width,
            u_plane: BufferStoreMut::Borrowed(u),
            u_stride: width / 2,
            v_plane: BufferStoreMut::Borrowed(v),
            v_stride: width / 2,
            width,
            height,
        };
        bgra_to_yuv420(
            &mut planes,
            pixels,
            stride,
            YuvRange::Limited,
            YuvStandardMatrix::Bt709,
            YuvConversionMode::Balanced,
        )?;
        let mut header = [0; 8];
        header[..4].copy_from_slice(&width.to_le_bytes());
        header[4..].copy_from_slice(&height.to_le_bytes());
        self.output.write_all(&header)?;
        self.output.write_all(&self.planar)?;
        self.output.flush()?;
        self.control.sent_height.store(profile.height, Relaxed);
        Ok(())
    }
}

fn borderless_allowed() -> bool {
    if unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_err() {
        return false;
    }
    let access = GraphicsCaptureAccess::RequestAccessAsync(GraphicsCaptureAccessKind::Borderless)
        .and_then(|request| request.join());
    unsafe { RoUninitialize() };
    matches!(access, Ok(AppCapabilityAccessStatus::Allowed))
}

enum BorderChange {
    Apply(bool),
    Denied,
}

fn listen(control: Arc<Control>, border: mpsc::Sender<BorderChange>) {
    for line in io::stdin()
        .lock()
        .lines()
        .map_while(std::result::Result::ok)
    {
        let fields: Vec<_> = line.split_ascii_whitespace().collect();
        match fields.as_slice() {
            ["frame"] => control.requested.store(true, Relaxed),
            ["border", "on"] => {
                let _ = border.send(BorderChange::Apply(true));
            }
            ["border", "off"] => {
                let reply = border.clone();
                thread::spawn(move || {
                    let change = if borderless_allowed() {
                        BorderChange::Apply(false)
                    } else {
                        BorderChange::Denied
                    };
                    let _ = reply.send(change);
                });
            }
            ["profile", height, fps] => {
                if let Some(profile) = Profile::from_fields(height, fps) {
                    control.profile.store(profile.pack(), Relaxed);
                }
            }
            _ => {}
        }
    }
    // The desktop process owns the session. Closing the pipe also ends an abandoned capture.
    std::process::exit(0);
}

fn capture_source(
    id: &str,
    control: Arc<Control>,
    border_changes: mpsc::Receiver<BorderChange>,
) -> Result<()> {
    let open = |border_visible| {
        let (_, item) = sources()?
            .into_iter()
            .find(|(source, _)| source.id == id)
            .ok_or("A fonte selecionada não está mais disponível.")?;
        Ok::<_, Box<dyn Error + Send + Sync>>(Capture::start_free_threaded(Settings::new(
            item,
            CursorCaptureSettings::Default,
            if border_visible {
                DrawBorderSettings::WithBorder
            } else {
                DrawBorderSettings::WithoutBorder
            },
            SecondaryWindowSettings::Default,
            MinimumUpdateIntervalSettings::Default,
            DirtyRegionSettings::Default,
            ColorFormat::Bgra8,
            control.clone(),
        ))?)
    };

    let mut height = Profile::unpack(control.profile.load(Relaxed)).height;
    let mut border_visible = true;
    let mut capture = open(border_visible)?;
    let mut refresh_at = None;
    while !capture.is_finished() {
        if let Ok(change) = border_changes.try_recv() {
            match change {
                BorderChange::Apply(requested) => {
                    if requested != border_visible {
                        capture.stop()?;
                        capture = match open(requested) {
                            Ok(updated) => {
                                border_visible = requested;
                                updated
                            }
                            Err(_) => {
                                eprintln!("BORDER failed");
                                capture = open(border_visible)?;
                                continue;
                            }
                        };
                    }
                    eprintln!("BORDER {}", if border_visible { "on" } else { "off" });
                }
                BorderChange::Denied => eprintln!("BORDER denied"),
            }
        }
        let requested_height = Profile::unpack(control.profile.load(Relaxed)).height;
        if height != requested_height {
            height = requested_height;
            refresh_at = Some(Instant::now() + Duration::from_millis(650));
        }
        if control.sent_height.load(Relaxed) == height {
            refresh_at = None;
        } else if refresh_at.is_some_and(|deadline| Instant::now() >= deadline) {
            // An idle WGC source may need a new session to yield a full-size frame.
            refresh_at = None;
            capture.stop()?;
            capture = open(border_visible)?;
        }
        thread::sleep(Duration::from_millis(50));
    }
    capture.wait()?;
    Ok(())
}

fn run() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    match args.as_slice() {
        [command] if command == "list" => {
            let items: Vec<_> = sources()?.into_iter().map(|(source, _)| source).collect();
            serde_json::to_writer(io::stdout().lock(), &items)?;
        }
        [command, id, owner] if command == "audio" => {
            audio::capture(id, owner.parse()?)?;
        }
        [command, id, height, fps] if command == "run" => {
            let profile = Profile::from_fields(height, fps).ok_or("Perfil inválido.")?;
            let control = Arc::new(Control {
                profile: AtomicU32::new(profile.pack()),
                requested: AtomicBool::new(false),
                sent_height: AtomicU32::new(0),
            });
            let (border, border_changes) = mpsc::channel();
            let reader = control.clone();
            thread::spawn(move || listen(reader, border));
            capture_source(id, control, border_changes)?;
        }
        _ => return Err("Comando de captura inválido.".into()),
    }
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::Profile;

    #[test]
    fn scales_to_the_profile_preserving_aspect_and_even_chroma() {
        let profile = Profile {
            height: 720,
            fps: 30,
        };
        assert_eq!(profile.dimensions(1920, 1080), (1280, 720));
        assert_eq!(
            Profile {
                height: 480,
                fps: 30
            }
            .dimensions(1920, 1080),
            (852, 480)
        );
        assert_eq!(
            Profile {
                height: 1080,
                fps: 60
            }
            .dimensions(1920, 1080),
            (1920, 1080)
        );
        assert_eq!(profile.dimensions(1080, 1920), (404, 720));
        assert_eq!(profile.dimensions(5120, 1440), (1280, 360));
        let qhd = Profile::from_fields("1440", "60").expect("QHD profile");
        assert_eq!(qhd.dimensions(3840, 2160), (2560, 1440));
        assert_eq!(qhd.dimensions(2560, 1440), (2560, 1440));
        assert_eq!(qhd.dimensions(1920, 1080), (1920, 1080));
        assert_eq!(profile.dimensions(853, 479), (852, 478));
    }
}
