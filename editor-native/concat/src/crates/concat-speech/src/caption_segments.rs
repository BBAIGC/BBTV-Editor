//! Readable subtitle cues for both Whisper and the BBTV speech bridge.

use crate::transcribe::Segment;

#[derive(Clone, Debug)]
pub struct TimedToken {
    pub text: String,
    pub start: f64,
    pub end: f64,
}

fn cjk(char: char) -> bool {
    matches!(char as u32, 0x2e80..=0x9fff | 0xac00..=0xd7af | 0xf900..=0xfaff | 0x20000..=0x3134f)
}

fn units(char: char) -> f64 {
    if cjk(char) {
        1.0
    } else if char.is_alphanumeric() {
        0.5
    } else if char.is_whitespace() {
        0.0
    } else {
        0.15
    }
}

fn compact(text: &str) -> String {
    text.chars().filter(|char| !char.is_whitespace()).collect()
}

fn word_middle(chars: &[char], at: usize) -> bool {
    if at == 0 || at == chars.len() {
        return false;
    }
    let word =
        |char: char| !cjk(char) && (char.is_alphanumeric() || matches!(char, '\'' | '’' | '-'));
    word(chars[at - 1]) && word(chars[at])
}

fn sentence_end(chars: &[char], at: usize) -> bool {
    match chars[at - 1] {
        '。' | '！' | '？' | '!' | '?' | '\n' => true,
        '.' => {
            !(at > 1
                && chars[at - 2].is_ascii_digit()
                && chars.get(at).is_some_and(char::is_ascii_digit))
                && chars
                    .get(at)
                    .is_none_or(|char| char.is_whitespace() || matches!(char, '"' | '”' | '’'))
        }
        _ => false,
    }
}

fn clause_start(chars: &[char], at: usize) -> bool {
    let rest: String = chars[at..].iter().take(4).collect();
    [
        "但是",
        "不过",
        "然后",
        "所以",
        "因为",
        "如果",
        "而且",
        "并且",
        "同时",
        "接下来",
        "最后",
        "首先",
        "另外",
        "因此",
        "其实",
        "现在",
        "我们可以",
        "你可以",
    ]
    .iter()
    .any(|prefix| rest.starts_with(prefix))
}

fn text_ranges(chars: &[char], target: f64, token_ends: Option<&[usize]>) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut from = 0;
    while from < chars.len() {
        let mut used = 0.0;
        let mut best = None;
        let mut final_end = chars.len();
        for to in from + 1..=chars.len() {
            used += units(chars[to - 1]);
            if word_middle(chars, to) || token_ends.is_some_and(|ends| !ends.contains(&to)) {
                continue;
            }
            if sentence_end(chars, to) {
                final_end = to;
                while final_end < chars.len()
                    && matches!(chars[final_end], '"' | '”' | '’' | '」' | '』' | '）' | ')')
                {
                    final_end += 1;
                }
                break;
            }
            if used >= target * 0.45 {
                let boundary =
                    if matches!(chars[to - 1], '，' | ',' | '；' | ';' | '：' | ':' | '、') {
                        50.0
                    } else if clause_start(chars, to) {
                        36.0
                    } else if chars[to - 1].is_whitespace() {
                        20.0
                    } else {
                        0.0
                    };
                let score = boundary - (used - target).abs() * 3.0;
                if best.is_none_or(|(_, value)| score > value) {
                    best = Some((to, score));
                }
            }
            if used >= target + 2.0 {
                final_end = best.map_or(to, |(index, _)| index);
                break;
            }
        }
        if final_end <= from {
            final_end = from + 1;
        }
        ranges.push((from, final_end));
        from = final_end;
    }
    ranges
}

/// Word times remain authoritative. Untimed text is divided only inside its original ASR span.
pub fn split_caption(segment: Segment, tokens: &[TimedToken]) -> Vec<Segment> {
    if !segment.start.is_finite()
        || !segment.end.is_finite()
        || segment.end <= segment.start
        || segment.text.trim().is_empty()
    {
        return Vec::new();
    }
    let chars: Vec<char> = segment.text.trim().chars().collect();
    let total: f64 = chars.iter().map(|char| units(*char)).sum();
    let count = ((segment.end - segment.start) / 4.0).ceil().max(1.0);
    let target = (total / count).clamp(4.0, 16.0);
    let valid_tokens = !tokens.is_empty()
        && tokens.len() <= 5000
        && tokens.iter().enumerate().all(|(index, token)| {
            token.start.is_finite()
                && token.end.is_finite()
                && token.end >= token.start
                && token.start >= segment.start - 0.1
                && token.end <= segment.end + 0.1
                && (index == 0 || token.start >= tokens[index - 1].start)
        })
        && compact(
            &tokens
                .iter()
                .map(|token| token.text.as_str())
                .collect::<String>(),
        ) == compact(&segment.text);
    let mut token_by_character = Vec::new();
    let mut token_ends = Vec::new();
    if valid_tokens {
        for (index, token) in tokens.iter().enumerate() {
            token_by_character.extend(std::iter::repeat_n(
                index,
                compact(&token.text).chars().count(),
            ));
        }
        let mut visible = 0;
        for (index, char) in chars.iter().enumerate() {
            if !char.is_whitespace() {
                visible += 1;
            }
            if visible > 0 && token_by_character.get(visible) != token_by_character.get(visible - 1)
            {
                token_ends.push(index + 1);
            }
        }
    }
    let ranges = text_ranges(
        &chars,
        target,
        valid_tokens.then_some(token_ends.as_slice()),
    );
    let texts: Vec<String> = ranges
        .iter()
        .map(|(from, to)| {
            chars[*from..*to]
                .iter()
                .collect::<String>()
                .trim()
                .to_owned()
        })
        .filter(|text| !text.is_empty())
        .collect();
    if texts.len() <= 1 {
        return vec![segment];
    }
    if valid_tokens {
        let mut offset = 0;
        let mut timed: Vec<Segment> = texts
            .iter()
            .map(|text| {
                let length = compact(text).chars().count();
                let first = &tokens[token_by_character[offset]];
                let last = &tokens[token_by_character[offset + length - 1]];
                offset += length;
                Segment {
                    start: first.start.max(segment.start),
                    end: last.end.min(segment.end),
                    text: text.clone(),
                }
            })
            .collect();
        for index in 0..timed.len() - 1 {
            timed[index].end = timed[index].end.min(timed[index + 1].start);
        }
        if timed.iter().all(|cue| cue.end > cue.start) {
            return timed;
        }
    }
    let weights: Vec<f64> = texts
        .iter()
        .map(|text| text.chars().map(units).sum::<f64>().max(0.1))
        .collect();
    let total: f64 = weights.iter().sum();
    let mut at = segment.start;
    texts
        .into_iter()
        .enumerate()
        .map(|(index, text)| {
            let start = at;
            at = if index + 1 == weights.len() {
                segment.end
            } else {
                at + (segment.end - segment.start) * weights[index] / total
            };
            Segment {
                start,
                end: at,
                text,
            }
        })
        .collect()
}

pub fn segment_captions(segments: Vec<Segment>) -> Vec<Segment> {
    segments
        .into_iter()
        .flat_map(|segment| split_caption(segment, &[]))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn cue(text: &str, end: f64) -> Segment {
        Segment {
            start: 0.0,
            end,
            text: text.to_owned(),
        }
    }
    fn joined(cues: &[Segment]) -> String {
        compact(&cues.iter().map(|cue| cue.text.as_str()).collect::<String>())
    }

    #[test]
    fn continuous_chinese_speech_breaks_at_clauses_without_losing_characters() {
        let text = "今天我们来介绍字幕功能，首先把视频放进时间轴，然后选择要识别的片段，但是没有停顿的长句也应该分成容易阅读的短句，最后检查字幕和声音是否对应。";
        let cues = split_caption(cue(text, 24.0), &[]);
        assert!(cues.len() >= 5);
        assert_eq!(joined(&cues), compact(text));
        assert_eq!(cues[0].start, 0.0);
        assert_eq!(cues.last().unwrap().end, 24.0);
        for pair in cues.windows(2) {
            assert_eq!(pair[0].end, pair[1].start);
        }
        assert!(cues.iter().any(|cue| cue.text.starts_with("然后")));
    }

    #[test]
    fn english_words_and_decimal_numbers_are_never_broken() {
        let text = "These subtitles should preserve extraordinary words and 2.5 second timings, even without a long silence between the sentences.";
        let cues = split_caption(cue(text, 16.0), &[]);
        assert!(cues.len() >= 3);
        assert_eq!(joined(&cues), compact(text));
        for word in text.split_whitespace() {
            assert!(
                cues.iter().any(|cue| cue.text.contains(word)),
                "broken word: {word}"
            );
        }
    }

    #[test]
    fn timed_words_keep_actual_speech_times_and_gaps() {
        let words = [
            "今天我们讨论字幕功能，",
            "然后检查每句话的时间，",
            "最后保留完整的原文。",
        ];
        let tokens: Vec<TimedToken> = words
            .iter()
            .enumerate()
            .map(|(index, text)| TimedToken {
                text: (*text).to_owned(),
                start: 1.0 + index as f64 * 5.0,
                end: 3.0 + index as f64 * 5.0,
            })
            .collect();
        let cues = split_caption(cue(&words.concat(), 15.0), &tokens);
        assert_eq!(cues.len(), 3);
        assert_eq!(joined(&cues), compact(&words.concat()));
        for (cue, token) in cues.iter().zip(&tokens) {
            assert_eq!(cue.start, token.start);
            assert_eq!(cue.end, token.end);
        }
    }

    #[test]
    fn incompatible_token_text_falls_back_within_the_source_span() {
        let text = "这是一条没有长停顿但是仍然需要分成多个阅读片段的中文长句。";
        let tokens = [TimedToken {
            text: "不匹配的识别文本".into(),
            start: 1.0,
            end: 2.0,
        }];
        let cues = split_caption(cue(text, 12.0), &tokens);
        assert_eq!(joined(&cues), compact(text));
        assert!(cues.len() > 1);
        assert_eq!(cues[0].start, 0.0);
        assert_eq!(cues.last().unwrap().end, 12.0);
    }

    #[test]
    fn short_existing_cues_stay_unchanged() {
        let segment = cue("你好，世界。", 2.0);
        assert_eq!(segment_captions(vec![segment.clone()]), vec![segment]);
    }

    #[test]
    fn english_word_times_remain_token_boundaries_with_uneven_delivery() {
        let words = [
            "We ",
            "need ",
            "accurate ",
            "subtitle ",
            "timings, ",
            "even ",
            "when ",
            "the ",
            "speaker ",
            "changes ",
            "their ",
            "pace.",
        ];
        let tokens: Vec<TimedToken> = words
            .iter()
            .enumerate()
            .map(|(index, text)| TimedToken {
                text: (*text).into(),
                start: 1.0 + index as f64 * 0.9,
                end: 1.4 + index as f64 * 0.9,
            })
            .collect();
        let cues = split_caption(cue(&words.concat(), 14.0), &tokens);
        assert!(cues.len() >= 3);
        assert_eq!(joined(&cues), compact(&words.concat()));
        for cue in &cues {
            assert!(tokens.iter().any(|token| token.start == cue.start));
            assert!(tokens.iter().any(|token| token.end == cue.end));
        }
        for pair in cues.windows(2) {
            assert!(pair[0].end <= pair[1].start);
        }
    }

    #[test]
    fn short_fast_sentences_keep_their_actual_end_without_minimum_duration_overlap() {
        let cues = split_caption(cue("你好。再见。", 0.16), &[]);
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].end, cues[1].start);
        assert_eq!(cues[1].end, 0.16);
        assert!(cues.iter().all(|cue| cue.end - cue.start < 0.2));
    }
}
