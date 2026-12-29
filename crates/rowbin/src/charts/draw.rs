//! Only render our own geometry and escaped labels. Provider output and imported
//! data are never interpreted as markup, external resources or style strings.
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::fmt::Write;

const PALETTE: [&str; 16] = [
    "#396cdf", "#eb7046", "#169877", "#9c66dc", "#dd9c36", "#438fae", "#bc5279", "#66795a",
    "#758dec", "#ca574c", "#60afa5", "#7264a5", "#c29249", "#116e9c", "#916379", "#acb64d",
];
fn color(i: usize) -> &'static str {
    PALETTE[i % PALETTE.len()]
}
fn escape(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_control() && !matches!(c, '\u{fffe}' | '\u{ffff}'))
        .collect::<String>()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
fn short(s: &str, n: usize) -> String {
    let mut value = s.chars().take(n).collect::<String>();
    if s.chars().nth(n).is_some() {
        value.push('…');
    }
    escape(&value)
}
fn tick(n: f64) -> String {
    if n == 0. {
        return "0".into();
    }
    if !(0.001..1e7).contains(&n.abs()) {
        return format!("{n:.2e}");
    }
    let raw = format!("{n:.6}");
    let text = raw.trim_end_matches('0').trim_end_matches('.');
    let int = text.split('.').next().unwrap().trim_start_matches('-');
    if int.len() <= 3 {
        return text.to_owned();
    }
    let mut out = String::new();
    if n.is_sign_negative() {
        out.push('-');
    }
    for (idx, ch) in int.chars().enumerate() {
        if idx > 0 && (int.len() - idx).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out.push_str(&text.trim_start_matches('-')[int.len()..]);
    out
}
// Rounding the domain to a common step keeps zero on a grid line. Counts
// have integer ticks even for a group containing just a single record.
fn axis(min: f64, max: f64, count: bool) -> Vec<f64> {
    if min == max {
        return vec![0.0, 1.0];
    }
    let rough = max / 4.0 - min / 4.0;
    let power = 10_f64.powi(rough.log10().floor().clamp(-307.0, 307.0) as i32);
    let mut step = [1., 2., 2.5, 5., 10.]
        .into_iter()
        .map(|v| v * power)
        .find(|v| *v >= rough)
        .unwrap_or(power * 10.);
    if count {
        step = step.ceil().max(1.0);
    }
    let low = (min / step).floor() as i32;
    let high = (max / step).ceil() as i32;
    let ticks: Vec<_> = (low..=high).map(|n| step * n as f64).collect();
    if ticks.len() < 2
        || !ticks[0].is_finite()
        || !ticks.last().unwrap().is_finite()
        || rough < 1e-307
    {
        // At the limits of f64 rounding outwards can overflow or underflow.
        return if min < 0.0 && max > 0.0 {
            vec![min, 0.0, max]
        } else {
            vec![min, max]
        };
    }
    ticks
}
fn draw(chart: &Value, interactive: bool) -> Result<(String, Value)> {
    let spec = &chart["spec"];
    let data = &chart["data"];
    let kind = spec["type"].as_str().context("Chart type")?;
    let series = data["series"].as_array().context("Missing values")?;
    let labels = data["labels"].as_array().context("Missing categories")?;
    let n = labels.len();
    let m = series.len();
    // Keep exported images inert. In Chart Studio a transparent SVG overlay
    // uses these same plot coordinates. Dense charts have the Data table.
    let mut paths = vec![];
    let targets = interactive
        && n * m <= 1000
        && matches!(spec["aggregation"].as_str(), Some("sum" | "count"));
    let bottom = 430.;
    let top = 94.;
    let left = if kind == "bar" { 200. } else { 111. };
    let right = 915.;
    let h = bottom - top;
    let w = right - left;
    let height = if kind == "pie" {
        540.max(125 + 22 * n.div_ceil(2))
    } else {
        508 + 28 * m.div_ceil(4)
    };
    let title = spec["title"].as_str().unwrap_or_default();
    let xlabel = short(spec["xTitle"].as_str().unwrap_or_default(), 56);
    let ylabel = short(spec["yTitle"].as_str().unwrap_or_default(), 56);
    let mut svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 {height}" width="960" height="{height}" role="img"><title>{}</title><rect width="960" height="{height}" fill="#fff"/><g font-family="Arial, sans-serif" font-size="15" fill="#4c5a71"><text x="38" y="46" font-size="25" font-weight="bold" fill="#192637">{}</text>"##,
        escape(title),
        short(title, 59)
    );
    let label = |i: usize, len: usize| short(labels[i].as_str().unwrap_or_default(), len);
    if kind == "pie" {
        let values = series[0]["values"].as_array().unwrap();
        let total: f64 = values.iter().filter_map(Value::as_f64).sum();
        let mut angle = -std::f64::consts::FRAC_PI_2;
        let point = |a: f64| format!("{:.3},{:.3}", 237. + 173. * a.cos(), 292. + 173. * a.sin());
        write!(svg, r#"<text x="38" y="79">{ylabel} · {xlabel}</text>"#)?;
        for (i, v) in values.iter().enumerate() {
            let portion = v.as_f64().unwrap_or_default() / total;
            let next = angle + std::f64::consts::TAU * portion;
            let c = color(i);
            if portion >= 1. {
                if targets {
                    paths.push(json!([
                        i,
                        0,
                        "M64 292a173 173 0 1 0 346 0a173 173 0 1 0 -346 0Z"
                    ]));
                }
                write!(svg, r#"<circle cx="237" cy="292" r="173" fill="{c}"/>"#)?;
            } else if portion > 0. {
                let d = format!(
                    "M237,292 L{} A173,173 0 {} 1 {} Z",
                    point(angle),
                    u8::from(portion > 0.5),
                    point(next)
                );
                if targets {
                    paths.push(json!([i, 0, d]));
                }
                write!(
                    svg,
                    r##"<path d="{d}" fill="{c}" stroke="#fff" stroke-width="2"/>"##
                )?;
            }
            angle = next;
            let cols = if n > 18 { 2 } else { 1 };
            let y = 113 + (i / cols) * 22;
            let x = 450 + 248 * (i % cols);
            write!(
                svg,
                r#"<circle cx="{x}" cy="{}" r="6" fill="{c}"/><text x="{}" y="{y}">{}</text><text x="{}" y="{y}" text-anchor="end">{:.1}%</text>"#,
                y - 5,
                x + 16,
                label(i, if cols == 1 { 38 } else { 14 }),
                x + if cols == 1 { 445 } else { 218 },
                portion * 100.
            )?;
        }
    } else {
        let mut min = 0_f64;
        let mut max = 0_f64;
        for s in series {
            for v in s["values"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_f64)
            {
                min = min.min(v);
                max = max.max(v);
            }
        }
        let ticks = axis(min, max, spec["aggregation"] == "count");
        let (min, max) = (ticks[0], ticks[ticks.len() - 1]);
        let scale = max.max(-min);
        let span = max / scale - min / scale;
        let horizontal = kind == "bar";
        let dimension = if horizontal { h } else { w };
        let step = dimension / n as f64;
        let value = |amount: f64| {
            let fraction = (amount / scale - min / scale) / span;
            if horizontal {
                left + w * fraction
            } else {
                bottom - h * fraction
            }
        };
        let zero = value(0.);
        let (xt, yt) = if horizontal {
            (&ylabel, &xlabel)
        } else {
            (&xlabel, &ylabel)
        };
        write!(
            svg,
            r#"<text x="38" y="77">{yt}</text><text x="{}" y="488" text-anchor="middle">{xt}</text>"#,
            left + w / 2.
        )?;
        for a in ticks {
            let pos = value(a);
            let (x1, y1, x2, y2, x, y, align) = if horizontal {
                (pos, top, pos, bottom, pos, bottom + 25., "middle")
            } else {
                (left, pos, right, pos, left - 12., pos + 5., "end")
            };
            let stroke = if a == 0.0 { "#acb9cb" } else { "#e1e7ee" };
            write!(
                svg,
                r##"<path d="M{x1:.3},{y1:.3} L{x2:.3},{y2:.3}" fill="none" stroke="{stroke}"/><text x="{x:.3}" y="{y:.3}" text-anchor="{align}">{}</text>"##,
                tick(a)
            )?;
        }
        let skip = n.div_ceil(if horizontal { 13 } else { 7 });
        for i in (0..n).step_by(skip) {
            let coord = step * (i as f64 + 0.5);
            let (x, y, anchor) = if horizontal {
                (left - 12., top + coord + 4., "end")
            } else {
                (left + coord, bottom + 25., "middle")
            };
            write!(
                svg,
                r#"<text x="{x:.2}" y="{y:.2}" text-anchor="{anchor}">{}</text>"#,
                label(i, if horizontal { 19 } else { 10 })
            )?;
        }
        for (j, s) in series.iter().enumerate() {
            let c = color(j);
            let x = 46 + (j % 4) * 226;
            let y = 518 + (j / 4) * 28;
            write!(
                svg,
                r#"<rect x="{x}" y="{}" rx="3" width="13" height="13" fill="{c}"/><text x="{}" y="{y}">{}</text>"#,
                y - 12,
                x + 22,
                short(s["name"].as_str().unwrap_or_default(), 21)
            )?;
            let band = step * 0.74 / m as f64;
            let mut line = String::new();
            let mut pen = false;
            for (i, v) in s["values"].as_array().unwrap().iter().enumerate() {
                let Some(num) = v.as_f64() else {
                    pen = false;
                    continue;
                };
                let end = value(num);
                let offset = step * (i as f64 + 0.13) + band * j as f64;
                if kind == "line" {
                    let center = left + step * (i as f64 + 0.5);
                    write!(line, "{}{center:.3},{end:.3} ", if pen { "L" } else { "M" })?;
                    if targets {
                        paths.push(json!([
                            i,
                            j,
                            format!(
                                "M{:.3},{end:.3}a10 10 0 1 0 20 0a10 10 0 1 0 -20 0Z",
                                center - 10.
                            )
                        ]));
                    }
                    if n <= 70 || !pen {
                        write!(
                            svg,
                            r#"<circle cx="{center:.3}" cy="{end:.3}" r="3.6" fill="{c}"/>"#
                        )?;
                    }
                    pen = true;
                } else {
                    let len = (end - zero).abs();
                    let start = zero.min(end);
                    let (x, y, bx, by) = if horizontal {
                        (start, top + offset, len, band * 0.94)
                    } else {
                        (left + offset, start, band * 0.94, len)
                    };
                    write!(
                        svg,
                        r#"<rect x="{x:.3}" y="{y:.3}" width="{bx:.3}" height="{by:.3}" fill="{c}" rx="3"/>"#
                    )?;
                    if targets {
                        paths.push(json!([
                            i,
                            j,
                            format!("M{x:.3},{y:.3}h{:.3}v{:.3}H{x:.3}Z", bx.max(1.), by.max(1.))
                        ]));
                    }
                    // Small single-series plots have room for their values.
                    // Keep narrow bars legible by putting the label outside.
                    if m == 1 && n <= 10 {
                        let label = tick(num);
                        let width = label.len() as f64 * 9. + 18.;
                        let inside = if horizontal { bx > width } else { by > 30. };
                        let ink = if inside { "#fff" } else { "#30425e" };
                        let (tx, ty, anchor) = if horizontal {
                            let before = (num >= 0.) == inside;
                            (
                                end + if before { -10. } else { 10. },
                                y + by / 2. + 5.,
                                if before { "end" } else { "start" },
                            )
                        } else {
                            (
                                x + bx / 2.,
                                end + if (num >= 0.) == inside { 20. } else { -9. },
                                "middle",
                            )
                        };
                        if horizontal || width <= step {
                            write!(
                                svg,
                                r#"<text x="{tx:.2}" y="{ty:.2}" text-anchor="{anchor}" fill="{ink}" font-weight="bold">{label}</text>"#
                            )?;
                        }
                    }
                }
            }
            if !line.is_empty() {
                write!(
                    svg,
                    r#"<path d="{line}" stroke="{c}" fill="none" stroke-width="3" stroke-linejoin="round"/>"#
                )?;
            }
        }
    }
    svg.push_str("</g></svg>");
    Ok((svg, json!({"height":height,"paths":paths})))
}
pub fn preview(c: &mut Value) -> Result<()> {
    let (svg, targets) = draw(c, true)?;
    c["svg"] = json!(STANDARD.encode(svg));
    c["targets"] = targets;
    Ok(())
}
pub fn export(c: &Value, format: &str, destination: Option<&str>) -> Result<Value> {
    let (svg, _) = draw(c, false)?;
    let (mime, bytes) = match format {
        "svg" => ("image/svg+xml", svg.into_bytes()),
        "png" => {
            use resvg::{tiny_skia, usvg};
            let mut opts = usvg::Options::default();
            opts.fontdb_mut().load_system_fonts();
            opts.fontdb_mut().set_sans_serif_family("Arial");
            let tree = usvg::Tree::from_data(svg.as_bytes(), &opts)?;
            let size = tree.size().to_int_size();
            let mut pixels = tiny_skia::Pixmap::new(size.width() * 2, size.height() * 2)
                .context("Image too large")?;
            resvg::render(
                &tree,
                tiny_skia::Transform::from_scale(2., 2.),
                &mut pixels.as_mut(),
            );
            ("image/png", pixels.encode_png()?)
        }
        _ => bail!("Choose PNG or SVG"),
    };
    if let Some(name) = destination {
        let path = crate::store::canonical(std::path::Path::new(name))?;
        ensure!(
            path.extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case(format)),
            "Choose a .{format} destination"
        );
        crate::store::persist(&path, "", &bytes)?;
        return Ok(json!({"mime":mime,"format":format,"id":c["id"],"path":path}));
    }
    Ok(json!({"mime":mime,"format":format,"id":c["id"],"data":STANDARD.encode(bytes)}))
}
