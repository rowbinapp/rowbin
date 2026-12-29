//! Recognize only the pixels not already accounted for by PDF text. Keep
//! word boxes in the page's original orientation for selection and export.
use super::{Word, worker::assets};
use anyhow::{Context, Result, ensure};
use image::{GrayImage, imageops};
use std::{
    io::Write,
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
fn tesseract(image: &GrayImage, languages: &str, mode: &str) -> Result<String> {
    let root = assets()?;
    let mut cmd = Command::new(root.join(if cfg!(windows) {
        "bin/tesseract.exe"
    } else if cfg!(target_os = "linux") {
        "bin/tesseract"
    } else {
        "MacOS/tesseract"
    }));
    cmd.args(["stdin", "stdout", "--tessdata-dir"])
        .arg(root.join("Resources/tessdata"))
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
pub fn recognize(image: GrayImage, languages: &str) -> Result<Vec<Word>> {
    let ink = image
        .as_raw()
        .iter()
        .filter(|&&v| v < 205)
        .take(1000)
        .count();
    if ink < 24 {
        return Ok(vec![]);
    }
    let orientation = if ink >= 1000 {
        tesseract(&image, "osd", "0")?
            .lines()
            .find_map(|s| {
                s.strip_prefix("Rotate: ")
                    .and_then(|s| s.parse::<u16>().ok())
            })
            .unwrap_or_default()
    } else {
        0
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
        )?;
        let mut words = parse(&tsv, bitmap.width() as f32, bitmap.height() as f32, angle)?;
        if angle == orientation && words.is_empty() {
            words = parse(
                &tesseract(bitmap, languages, "6")?,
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
    Ok(best)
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
        row.sort_by(|a, b| a.x.total_cmp(&b.x));
        for (i, w) in row.iter_mut().enumerate() {
            w.newline = i == 0;
        }
        start = end;
    }
}
