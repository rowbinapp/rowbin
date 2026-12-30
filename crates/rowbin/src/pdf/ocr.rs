//! Recognize only the pixels not already accounted for by PDF text. Keep
//! word boxes in the page's original orientation for selection and export.
use super::{Word, worker::assets};
use anyhow::{Context, Result, ensure};
use image::{GrayImage, imageops};
use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

pub fn mask(image: &mut GrayImage, words: &[Word]) {
    let (width, height) = image.dimensions();
    for word in words {
        let x0 = ((word.x * width as f32) as usize).saturating_sub(3);
        let y0 = ((word.y * height as f32) as u32).saturating_sub(3);
        let x1 = (((word.x + word.w) * width as f32).ceil() as usize + 3).min(width as usize);
        let y1 = (((word.y + word.h) * height as f32).ceil() as u32 + 3).min(height);
        let stride = width as usize;
        for y in y0..y1 {
            let start = y as usize * stride;
            image.as_mut()[start + x0..start + x1].fill(255);
        }
    }
}
fn tesseract(
    image: &GrayImage,
    languages: &str,
    mode: &str,
    tessdata_dir: Option<&Path>,
) -> Result<String> {
    let root = assets()?;
    let bundled_dir = root.join("Resources/tessdata");
    let data_dir = if mode == "0" {
        bundled_dir.as_path()
    } else {
        tessdata_dir.unwrap_or(bundled_dir.as_path())
    };
    let mut cmd = Command::new(root.join(if cfg!(windows) {
        "bin/tesseract.exe"
    } else if cfg!(target_os = "linux") {
        "bin/tesseract"
    } else {
        "MacOS/tesseract"
    }));
    cmd.args(["stdin", "stdout", "--tessdata-dir"])
        .arg(data_dir)
        .args(["--dpi", "240", "--psm", mode, "-l", languages]);
    if mode != "0" {
        cmd.args(["-c", "tessedit_create_tsv=1"]);
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("Cannot start bundled Tesseract")?;
    let mut input = child.stdin.take().unwrap();
    write!(input, "P5\n{} {}\n255\n", image.width(), image.height())?;
    input.write_all(image.as_raw())?;
    drop(input);
    let result = child.wait_with_output()?;
    // Orientation detection can legitimately have too few characters.
    ensure!(
        mode == "0" || result.status.success(),
        "OCR failed. Verify the bundled language data or retry with fewer languages."
    );
    Ok(String::from_utf8(result.stdout)?)
}
fn parse_osd(raw: &str) -> (u16, Option<String>) {
    let mut rotate = 0u16;
    let mut script: Option<String> = None;
    let mut script_conf = 0.0f32;
    for line in raw.lines() {
        if let Some(val) = line.strip_prefix("Rotate: ")
            && let Ok(deg) = val.trim().parse::<u16>()
        {
            rotate = deg;
        } else if let Some(val) = line.strip_prefix("Script: ") {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                script = Some(trimmed.to_string());
            }
        } else if let Some(val) = line.strip_prefix("Script confidence: ")
            && let Ok(conf) = val.trim().parse::<f32>()
        {
            script_conf = conf;
        }
    }
    let detected = if script_conf >= 2.0 { script } else { None };
    (rotate, detected)
}
fn parse(tsv: &str, width: f32, height: f32, rotation: u16) -> Result<Vec<Word>> {
    let mut words = vec![];
    let mut line = String::new();
    for row in tsv.lines().skip(1) {
        let c = row.splitn(12, '\t').collect::<Vec<_>>();
        if c.len() != 12 || c[0] != "5" || c[11].trim().is_empty() {
            continue;
        }
        let key = c[2..5].join(".");
        let confidence = c[10].parse::<f32>()?;
        if !(0.0..=100.).contains(&confidence) {
            continue;
        }
        let x = c[6].parse::<f32>()? / width;
        let y = c[7].parse::<f32>()? / height;
        let w = c[8].parse::<f32>()? / width;
        let h = c[9].parse::<f32>()? / height;
        let (x, y, w, h) = match rotation {
            90 => (y, 1. - x - w, h, w),
            180 => (1. - x - w, 1. - y - h, w, h),
            270 => (1. - y - h, x, h, w),
            _ => (x, y, w, h),
        };
        if w * h <= 0. || x < -0.001 || y < -0.001 || x + w > 1.001 || y + h > 1.001 {
            continue;
        }
        words.push(Word {
            text: c[11].trim().to_owned(),
            x,
            y,
            w,
            h,
            angle: (360 - rotation) % 360,
            newline: line != key,
            confidence: Some(confidence),
        });
        line = key;
    }
    Ok(words)
}
fn score(words: &[Word]) -> f32 {
    if words.is_empty() {
        return -1.;
    }
    let sum = words
        .iter()
        .map(|w| w.confidence.unwrap_or_default())
        .sum::<f32>();
    sum / words.len() as f32 + words.len().min(10) as f32
}
pub fn recognize(
    image: GrayImage,
    languages: &str,
    tessdata_dir: Option<&Path>,
) -> Result<(Vec<Word>, Option<String>)> {
    let ink = image
        .as_raw()
        .iter()
        .filter(|&&v| v < 205)
        .take(1000)
        .count();
    if ink < 24 {
        return Ok((vec![], None));
    }
    let (orientation, detected_script) = if ink >= 1000 {
        parse_osd(&tesseract(&image, "osd", "0", None)?)
    } else {
        (0, None)
    };
    let mut best = vec![];
    for angle in [orientation, 0, 90, 270, 180]
        .into_iter()
        .enumerate()
        .filter_map(|(i, r)| (i == 0 || r != orientation).then_some(r))
    {
        let rotated;
        let bitmap = if angle == 0 {
            &image
        } else {
            rotated = match angle {
                90 => imageops::rotate90(&image),
                180 => imageops::rotate180(&image),
                _ => imageops::rotate270(&image),
            };
            &rotated
        };
        let tsv = tesseract(
            bitmap,
            languages,
            if angle == orientation { "3" } else { "6" },
            tessdata_dir,
        )?;
        let mut words = parse(&tsv, bitmap.width() as f32, bitmap.height() as f32, angle)?;
        if angle == orientation && words.is_empty() {
            words = parse(
                &tesseract(bitmap, languages, "6", tessdata_dir)?,
                bitmap.width() as f32,
                bitmap.height() as f32,
                angle,
            )?;
        }
        if score(&words) > score(&best) {
            best = words;
        }
        if score(&best) >= 70. || best.len() > 16 {
            break;
        }
    }
    Ok((best, detected_script))
}
fn is_rtl_char(c: char) -> bool {
    matches!(
        c as u32,
        0x0590..=0x05FF // Hebrew
            | 0x0600..=0x06FF // Arabic
            | 0x0750..=0x077F // Arabic Supplement
            | 0x08A0..=0x08FF // Arabic Extended-A
            | 0xFB50..=0xFDFF // Arabic Presentation Forms-A
            | 0xFE70..=0xFEFF // Arabic Presentation Forms-B
    )
}
fn row_is_rtl(row: &[Word]) -> bool {
    let mut rtl = 0usize;
    let mut ltr = 0usize;
    for w in row {
        for c in w.text.chars() {
            if is_rtl_char(c) {
                rtl += 1;
            } else if c.is_alphabetic() {
                ltr += 1;
            }
        }
    }
    rtl > 0 && rtl >= ltr
}
pub fn reading_order(words: &mut [Word]) {
    let mut start = 0;
    while start < words.len() {
        let limit = words[start].y + words[start].h * 0.65;
        let mut end = start + 1;
        while end < words.len() && words[end].y <= limit {
            end += 1;
        }
        let row = &mut words[start..end];
        if row_is_rtl(row) {
            row.sort_by(|a, b| b.x.total_cmp(&a.x));
        } else {
            row.sort_by(|a, b| a.x.total_cmp(&b.x));
        }
        for (i, w) in row.iter_mut().enumerate() {
            w.newline = i == 0;
        }
        start = end;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn word(text: &str, x: f32, y: f32) -> Word {
        Word {
            text: text.into(),
            x,
            y,
            w: 0.1,
            h: 0.05,
            angle: 0,
            newline: false,
            confidence: Some(90.0),
        }
    }

    #[test]
    fn reading_order_sorts_ltr_left_to_right_and_rtl_right_to_left() {
        let mut words = vec![
            word("world", 0.4, 0.1),
            word("Hello", 0.1, 0.1),
            word("ثاني", 0.2, 0.3),
            word("أول", 0.7, 0.3),
        ];
        reading_order(&mut words);
        let texts: Vec<&str> = words.iter().map(|w| w.text.as_str()).collect();
        assert_eq!(texts, vec!["Hello", "world", "أول", "ثاني"]);
        assert!(words[0].newline);
        assert!(!words[1].newline);
        assert!(words[2].newline);
        assert!(!words[3].newline);
    }

    #[test]
    fn osd_parser_extracts_rotation_and_confident_script() {
        let sample = "Page number: 0\nOrientation in degrees: 90\nRotate: 270\nOrientation confidence: 12.4\nScript: Greek\nScript confidence: 4.50\n";
        assert_eq!(parse_osd(sample), (270, Some("Greek".into())));
        let low = "Rotate: 0\nScript: Arabic\nScript confidence: 0.80\n";
        assert_eq!(parse_osd(low), (0, None));
    }
}
