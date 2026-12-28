export function fitViewerVideo(video: HTMLVideoElement) {
  const surface = video.parentElement!;
  let resolution: MediaQueryList | undefined;

  function fit() {
    if (!video.videoWidth || !video.videoHeight) return;

    surface.style.setProperty("--video-ratio", video.videoWidth + " / " + video.videoHeight);
    const bounds = surface.getBoundingClientRect();
    const dpi = window.devicePixelRatio;
    const left = Math.ceil(bounds.left * dpi);
    const top = Math.ceil(bounds.top * dpi);
    const availableWidth = Math.floor(bounds.right * dpi) - left;
    const availableHeight = Math.floor(bounds.bottom * dpi) - top;
    if (availableWidth < 1 || availableHeight < 1) return;

    // Size and center in physical pixels; CSS dimensions are device-independent.
    const fitScale = Math.min(availableWidth / video.videoWidth, availableHeight / video.videoHeight);
    const scale = document.fullscreenElement?.contains(surface) ? fitScale : Math.min(1, fitScale);
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));
    video.style.width = width / dpi + "px";
    video.style.height = height / dpi + "px";
    video.style.left = (left + Math.floor((availableWidth - width) / 2)) / dpi - bounds.left + "px";
    video.style.top = (top + Math.floor((availableHeight - height) / 2)) / dpi - bounds.top + "px";
  }

  function watchDpi() {
    resolution?.removeEventListener("change", watchDpi);
    resolution = matchMedia("(resolution: " + window.devicePixelRatio + "dppx)");
    resolution.addEventListener("change", watchDpi);
    fit();
  }

  const observer = new ResizeObserver(fit);
  observer.observe(surface);
  video.addEventListener("resize", fit);
  window.addEventListener("resize", fit);
  document.addEventListener("fullscreenchange", fit);
  watchDpi();

  return () => {
    observer.disconnect();
    video.removeEventListener("resize", fit);
    window.removeEventListener("resize", fit);
    document.removeEventListener("fullscreenchange", fit);
    resolution?.removeEventListener("change", watchDpi);
  };
}
