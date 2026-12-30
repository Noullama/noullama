use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    fs::OpenOptions,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

const IMAGE_TYPES: &[(&str, &str)] = &[
    ("png", "image/png"),
    ("apng", "image/apng"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("jfif", "image/jpeg"),
    ("gif", "image/gif"),
    ("bmp", "image/bmp"),
    ("webp", "image/webp"),
    ("avif", "image/avif"),
    ("svg", "image/svg+xml"),
    ("ico", "image/x-icon"),
    ("tif", "image/tiff"),
    ("tiff", "image/tiff"),
    ("heic", "image/heic"),
    ("heif", "image/heif"),
    ("jxl", "image/jxl"),
];
const AUDIO_TYPES: &[(&str, &str)] = &[
    ("wav", "audio/wav"),
    ("mp3", "audio/mpeg"),
    ("flac", "audio/flac"),
    ("ogg", "audio/ogg"),
    ("oga", "audio/ogg"),
    ("opus", "audio/opus"),
    ("m4a", "audio/mp4"),
    ("aac", "audio/aac"),
];
const MAX_IMAGE_BYTES: u64 = 60 * 1024 * 1024;
pub(crate) const MAX_TOTAL_BYTES: u64 = 60 * 1024 * 1024;

/// llama-server sets no payload limit, so cpp-httplib's default
/// (`CPPHTTPLIB_PAYLOAD_MAX_LENGTH`, 100 MiB at llama.cpp b13810) caps every
/// request body it receives, base64 media included. The media caps above are
/// decoded sizes; their base64 form must stay under this limit.
pub(crate) const LLAMA_SERVER_MAX_PAYLOAD_BYTES: u64 = 100 * 1024 * 1024;
const _: () = assert!(4 * ((MAX_TOTAL_BYTES + 2) / 3) <= LLAMA_SERVER_MAX_PAYLOAD_BYTES);

/// Serializes a request for llama-server, refusing one over its payload
/// limit with a Noullama error instead of letting the runtime reject it.
pub(crate) fn llama_payload(body: &serde_json::Value) -> Result<Vec<u8>, String> {
    llama_payload_within(body, LLAMA_SERVER_MAX_PAYLOAD_BYTES)
}

fn llama_payload_within(body: &serde_json::Value, limit: u64) -> Result<Vec<u8>, String> {
    let mut output = LimitedBytes::new(limit);
    serde_json::to_writer(&mut output, body).map_err(|error| {
        if output.exceeded {
            "Request is too large for llama-server (over its 100 MB payload limit). Remove images or shorten the state.".into()
        } else {
            error.to_string()
        }
    })?;
    Ok(output.data)
}

struct LimitedBytes {
    data: Vec<u8>,
    limit: u64,
    exceeded: bool,
}

impl LimitedBytes {
    fn new(limit: u64) -> Self {
        Self {
            data: Vec::new(),
            limit,
            exceeded: false,
        }
    }
}

impl Write for LimitedBytes {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() as u64 > self.limit - self.data.len() as u64 {
            self.exceeded = true;
            return Err(io::Error::other("Output size limit exceeded"));
        }
        self.data.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[tauri::command]
pub async fn pick_model_file(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    Ok(pick_files(
        window,
        "Choose a GGUF model",
        "GGUF model",
        &["gguf"],
        false,
    )
    .await?
    .into_iter()
    .next()
    .map(|path| path.to_string_lossy().into_owned()))
}

#[derive(serde::Serialize)]
pub struct PickedImage {
    name: String,
    mime: &'static str,
    // Original or converted bytes, only when the image cannot be sent by path.
    data: Option<String>,
    path: Option<String>,
    bytes: u64,
    thumb: Option<String>,
}

fn decode_picked_image(data: &[u8]) -> Option<image::DynamicImage> {
    let mut reader = image::ImageReader::new(io::Cursor::new(data))
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(512 * 1024 * 1024);
    reader.limits(limits);
    reader.decode().ok()
}

fn picker_thumbnail(decoded: &image::DynamicImage) -> Option<String> {
    let thumb = decoded.thumbnail(320, 320);
    // Composite only the small thumbnail, avoiding full-size RGB/RGBA copies.
    let mut rgb = thumb.to_rgb8();
    if thumb.color().has_alpha() {
        for (pixel, source) in rgb.pixels_mut().zip(thumb.to_rgba8().pixels()) {
            let alpha = u32::from(source[3]);
            for channel in 0..3 {
                pixel[channel] =
                    ((u32::from(source[channel]) * alpha + 255 * (255 - alpha) + 127) / 255) as u8;
            }
        }
    }
    let mut out = io::Cursor::new(Vec::new());
    rgb.write_to(&mut out, image::ImageFormat::Jpeg).ok()?;
    Some(format!(
        "data:image/jpeg;base64,{}",
        STANDARD.encode(out.into_inner())
    ))
}

#[tauri::command]
pub async fn pick_image_files(window: tauri::WebviewWindow) -> Result<Vec<PickedImage>, String> {
    let extensions: Vec<&str> = IMAGE_TYPES
        .iter()
        .map(|(extension, _)| *extension)
        .collect();
    let paths = pick_files(window, "Choose images", "Images", &extensions, true).await?;
    tauri::async_runtime::spawn_blocking(move || read_picked_images(paths))
        .await
        .map_err(|e| e.to_string())?
}

/// Reads one media file by path, for a request's `images` (image types
/// only) or `files` (image or audio types). MIME comes from the extension.
/// At most `limit` bytes plus one are read, so a caller enforcing a total
/// cap across several files can tell an over-cap read from a complete one;
/// a single file over `MAX_IMAGE_BYTES` is refused either way.
pub(crate) fn read_media_file(
    path: &Path,
    allow_audio: bool,
    limit: u64,
) -> Result<(&'static str, Vec<u8>), String> {
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let name = if name.is_empty() {
        path.to_string_lossy().into_owned()
    } else {
        name
    };
    // Path::extension() is None for a dotfile like ".png"; take the last
    // dot-relative suffix from the file name instead.
    let extension = name
        .rsplit_once('.')
        .map(|(_, ext)| ext)
        .unwrap_or_default();
    let mime = IMAGE_TYPES
        .iter()
        .chain(if allow_audio {
            AUDIO_TYPES.iter()
        } else {
            [].iter()
        })
        .find(|(ext, _)| extension.eq_ignore_ascii_case(ext))
        .map(|(_, mime)| *mime)
        .ok_or_else(|| {
            if allow_audio {
                format!("{name} is not a supported image or audio file.")
            } else {
                format!("{name} is not a supported image file.")
            }
        })?;
    let read_error = |error| format!("Could not read {name}: {error}");
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // A file can be replaced after it is named, or swapped for a FIFO.
        options.custom_flags(libc::O_NONBLOCK);
    }
    #[cfg(not(target_os = "linux"))]
    if !path.metadata().map_err(read_error)?.is_file() {
        return Err(format!("{name} is not a regular file."));
    }
    let file = options.open(path).map_err(read_error)?;
    let metadata = file.metadata().map_err(read_error)?;
    if !metadata.is_file() {
        return Err(format!("{name} is not a regular file."));
    }
    if metadata.len() > MAX_IMAGE_BYTES {
        return Err(format!("{name} is larger than 60 MB."));
    }
    let mut data = Vec::new();
    file.take(limit.min(MAX_IMAGE_BYTES) + 1)
        .read_to_end(&mut data)
        .map_err(read_error)?;
    if data.len() as u64 > MAX_IMAGE_BYTES {
        return Err(format!("{name} is larger than 60 MB."));
    }
    Ok((mime, data))
}

fn read_picked_images(paths: Vec<PathBuf>) -> Result<Vec<PickedImage>, String> {
    const TOTAL_ERROR: &str = "These images add up to more than 60 MB. Choose fewer images.";
    let mut source_total = 0;
    let mut attachment_total = 0;
    let mut images = Vec::new();
    for path in paths {
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let remaining = MAX_TOTAL_BYTES - source_total;
        let (mut mime, mut data) = read_media_file(&path, false, remaining)?;
        let bytes = data.len() as u64;
        if bytes > remaining {
            return Err(TOTAL_ERROR.into());
        }
        source_total += bytes;
        let native = matches!(mime, "image/png" | "image/jpeg" | "image/gif" | "image/bmp");
        let attachment_remaining = MAX_TOTAL_BYTES - attachment_total;
        if native && bytes > attachment_remaining {
            return Err(TOTAL_ERROR.into());
        }
        let decoded = decode_picked_image(&data);
        if !native {
            if let Some(decoded) = &decoded {
                let mut png = LimitedBytes::new(attachment_remaining);
                let encoded =
                    decoded.write_with_encoder(image::codecs::png::PngEncoder::new(&mut png));
                if png.exceeded {
                    return Err(if images.is_empty() {
                        format!("{name} is larger than 60 MB after converting it to PNG.")
                    } else {
                        TOTAL_ERROR.into()
                    });
                }
                if encoded.is_ok() {
                    mime = "image/png";
                    data = png.data;
                }
            }
        }
        let bytes = data.len() as u64;
        if bytes > attachment_remaining {
            return Err(TOTAL_ERROR.into());
        }
        let thumb = decoded.as_ref().and_then(picker_thumbnail);
        // Keep the original bytes if the path cannot round-trip through JSON
        // or would be rejected by the decision endpoint's path validator.
        let path = path
            .to_str()
            .filter(|path| native && crate::runtime::is_file_path(path))
            .map(str::to_owned);
        attachment_total += bytes;
        images.push(PickedImage {
            name,
            mime,
            data: path.is_none().then(|| STANDARD.encode(data)),
            path,
            bytes,
            thumb,
        });
    }
    Ok(images)
}

#[cfg(target_os = "linux")]
fn extension_glob(extension: &str) -> String {
    let mut pattern = String::from("*.");
    for ch in extension.chars() {
        if ch.is_ascii_alphabetic() {
            pattern.extend(['[', ch.to_ascii_lowercase(), ch.to_ascii_uppercase(), ']']);
        } else {
            pattern.push(ch);
        }
    }
    pattern
}

#[cfg(target_os = "linux")]
async fn pick_files(
    window: tauri::WebviewWindow,
    title: &'static str,
    label: &'static str,
    extensions: &[&str],
    multiple: bool,
) -> Result<Vec<PathBuf>, String> {
    use ashpd::{
        desktop::{
            file_chooser::{FileFilter, SelectedFiles},
            ResponseError,
        },
        WindowIdentifier,
    };
    use raw_window_handle::{HasDisplayHandle, HasWindowHandle};

    let parent = tauri::async_runtime::spawn_blocking(move || {
        let handle = window.window_handle().ok()?;
        let display = window.display_handle().ok().map(|display| display.as_raw());
        tauri::async_runtime::block_on(WindowIdentifier::from_raw_handle(
            &handle.as_raw(),
            display.as_ref(),
        ))
    })
    .await
    .map_err(|e| e.to_string())?;
    let filter = extensions
        .iter()
        .fold(FileFilter::new(label), |filter, extension| {
            filter.glob(&extension_glob(extension))
        });
    let result = async {
        SelectedFiles::open_file()
            .title(title)
            .identifier(parent)
            .modal(true)
            .multiple(multiple)
            .filter(filter)
            .send()
            .await?
            .response()
    }
    .await;
    match result {
        Ok(files) => files
            .uris()
            .iter()
            .map(|uri| {
                tauri::Url::parse(uri.as_str())
                    .ok()
                    .and_then(|url| url.to_file_path().ok())
                    .ok_or_else(|| {
                        "The file chooser returned a file that is unavailable locally.".into()
                    })
            })
            .collect(),
        Err(ashpd::Error::Response(ResponseError::Cancelled)) => Ok(Vec::new()),
        Err(error) => Err(format!(
            "Could not open the XDG Desktop Portal file chooser: {error}"
        )),
    }
}

#[cfg(not(target_os = "linux"))]
async fn pick_files(
    window: tauri::WebviewWindow,
    title: &'static str,
    label: &'static str,
    extensions: &[&str],
    multiple: bool,
) -> Result<Vec<PathBuf>, String> {
    use tauri_plugin_dialog::DialogExt;
    let dialog = window
        .dialog()
        .file()
        .add_filter(label, extensions)
        .set_title(title)
        .set_parent(&window);
    tauri::async_runtime::spawn_blocking(move || {
        let files = if multiple {
            dialog.blocking_pick_files().unwrap_or_default()
        } else {
            dialog.blocking_pick_file().into_iter().collect()
        };
        files
            .into_iter()
            .map(|file| file.into_path().map_err(|e| e.to_string()))
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn reveal_model_file(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || reveal_file(&path))
        .await
        .map_err(|e| e.to_string())?
}

fn reveal_file(path: &str) -> Result<(), String> {
    if !Path::new(path).is_file() {
        return Err("This file is missing or has not finished downloading.".into());
    }
    tauri_plugin_opener::reveal_item_in_dir(path)
        .map_err(|e| format!("Could not reveal the file in your file manager: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn extension_filters_include_mixed_case_paths() {
        let pattern = std::ffi::CString::new(extension_glob("gguf")).unwrap();
        for (name, expected) in [
            ("model.gguf", true),
            ("model.GgUf", true),
            ("model.gguf.part", false),
        ] {
            let name = std::ffi::CString::new(name).unwrap();
            // Both C strings stay valid for the duration of the call.
            assert_eq!(
                unsafe { libc::fnmatch(pattern.as_ptr(), name.as_ptr(), 0) } == 0,
                expected
            );
        }
    }

    #[test]
    fn media_caps_fit_llama_server_payload_limit() {
        // Decoded caps travel as base64 (+1/3) inside the JSON body, which
        // llama-server caps at LLAMA_SERVER_MAX_PAYLOAD_BYTES.
        let encoded = |bytes: u64| 4 * ((bytes + 2) / 3);
        assert!(encoded(MAX_IMAGE_BYTES) <= LLAMA_SERVER_MAX_PAYLOAD_BYTES);
        assert!(encoded(MAX_TOTAL_BYTES) <= LLAMA_SERVER_MAX_PAYLOAD_BYTES);
        let small = serde_json::json!({"state": "x\né"});
        let encoded = serde_json::to_vec(&small).unwrap();
        assert_eq!(
            llama_payload_within(&small, encoded.len() as u64).unwrap(),
            encoded
        );
        assert!(llama_payload_within(&small, encoded.len() as u64 - 1).is_err());
        let big = serde_json::json!({"images": ["x".repeat(2048)]});
        let error = llama_payload_within(&big, 1024).unwrap_err();
        assert!(error.contains("too large for llama-server"), "{error}");
    }

    #[test]
    fn reads_selected_images_with_names_and_enforces_size_limit() {
        let folder =
            std::env::temp_dir().join(format!("noullama-image-picker-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&folder).unwrap();
        let png = folder.join("Image with spaces.PNG");
        let webp = folder.join("other.webp");
        std::fs::write(&png, b"png").unwrap();
        std::fs::write(&webp, b"webp").unwrap();
        let images = read_picked_images(vec![png.clone(), webp.clone()]).unwrap();
        assert_eq!(images.len(), 2);
        // Native formats defer by path (no base64 through IPC at pick time);
        // the bogus png bytes do not decode, so no thumbnail either.
        assert_eq!(
            (&*images[0].name, images[0].mime, images[0].bytes),
            ("Image with spaces.PNG", "image/png", 3)
        );
        assert_eq!(images[0].data, None);
        assert_eq!(images[0].path.as_deref(), Some(png.to_str().unwrap()));
        assert_eq!(images[0].thumb, None);
        assert_eq!(images[1].mime, "image/webp");
        assert!(images[1].data.is_some());
        assert_eq!(images[1].path, None);

        OpenOptions::new()
            .write(true)
            .open(&webp)
            .unwrap()
            .set_len(MAX_IMAGE_BYTES + 1)
            .unwrap();
        assert_eq!(
            read_picked_images(vec![webp]).err().as_deref(),
            Some("other.webp is larger than 60 MB.")
        );
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_picker_path_that_cannot_round_trip_is_inlined() {
        use std::os::unix::ffi::OsStrExt;

        let folder = std::env::temp_dir().join(format!("noullama-picker-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join(std::ffi::OsStr::from_bytes(b"image-\xff.png"));
        std::fs::write(&path, b"png").unwrap();
        let images = read_picked_images(vec![path]).unwrap();
        std::fs::remove_dir_all(folder).unwrap();

        assert_eq!(images[0].path, None);
        assert_eq!(images[0].data.as_deref(), Some("cG5n"));
    }

    #[test]
    fn picker_thumbnail_makes_a_small_jpeg() {
        let image = image::DynamicImage::new_rgb8(8, 4);
        let mut png = std::io::Cursor::new(Vec::new());
        image.write_to(&mut png, image::ImageFormat::Png).unwrap();
        let decoded = decode_picked_image(&png.into_inner()).unwrap();
        let thumb = picker_thumbnail(&decoded).unwrap();
        assert!(thumb.starts_with("data:image/jpeg;base64,"));
        assert!(decode_picked_image(b"not an image").is_none());
    }

    #[test]
    #[ignore = "opens the system file manager; needs NOULLAMA_REVEAL_TEST_FILE"]
    fn real_file_manager_reveal() {
        let file = std::env::var("NOULLAMA_REVEAL_TEST_FILE").unwrap();
        let start = std::time::Instant::now();
        let result = reveal_file(&file);
        println!(
            "File manager response after {:?}: {result:?}",
            start.elapsed()
        );
        assert!(result.is_ok());
    }
}
