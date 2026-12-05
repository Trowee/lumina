//! Scheduling: Windows Task Scheduler registration (runs even when Lumina is
//! closed, can wake the PC) plus helpers for the in-app scheduler.

use chrono::{Datelike, Local, NaiveTime, TimeZone, Timelike};

use crate::settings::Schedule;
use crate::util;
use crate::{log_error, log_info};

pub const TASK_NAME: &str = "Lumina\\Nightly Maintenance";

const DAY_TAGS: [&str; 7] = [
    "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
];

fn parse_time(s: &str) -> (u32, u32) {
    NaiveTime::parse_from_str(s, "%H:%M")
        .map(|t| (t.hour(), t.minute()))
        .unwrap_or((3, 0))
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn build_xml(s: &Schedule) -> String {
    let (h, m) = parse_time(&s.time);
    let today = Local::now().date_naive();
    let start = format!("{}T{:02}:{:02}:00", today.format("%Y-%m-%d"), h, m);
    let days: Vec<u8> = if s.days.is_empty() {
        (0..7).collect()
    } else {
        s.days.clone()
    };
    let trigger_body = if days.len() >= 7 {
        "<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>".to_string()
    } else {
        let tags: String = days
            .iter()
            .filter(|&&d| d < 7)
            .map(|&d| format!("<{}/>", DAY_TAGS[d as usize]))
            .collect();
        format!("<ScheduleByWeek><DaysOfWeek>{tags}</DaysOfWeek><WeeksInterval>1</WeeksInterval></ScheduleByWeek>")
    };
    let exe = xml_escape(&util::exe_path());
    let ac = if s.only_on_ac { "true" } else { "false" };
    let wake = if s.wake_to_run { "true" } else { "false" };
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Lumina storage maintenance (cleanup and analysis in the background with limited CPU).</Description>
    <URI>\{TASK_NAME}</URI>
  </RegistrationInfo>
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>{start}</StartBoundary>
      <Enabled>true</Enabled>
      {trigger_body}
    </CalendarTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>{ac}</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>{ac}</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>{wake}</WakeToRun>
    <ExecutionTimeLimit>PT6H</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{exe}</Command>
      <Arguments>--scheduled</Arguments>
    </Exec>
  </Actions>
</Task>
"#
    )
}

pub fn register(s: &Schedule) -> Result<(), String> {
    let xml = build_xml(s);
    let path = std::env::temp_dir().join("lumina-task.xml");
    // Task Scheduler expects UTF-16 LE with BOM for this declaration
    let mut bytes: Vec<u8> = vec![0xFF, 0xFE];
    for u in xml.encode_utf16() {
        bytes.extend_from_slice(&u.to_le_bytes());
    }
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    let p = path.to_string_lossy().to_string();
    let (ok, out) = util::run_hidden("schtasks.exe", &["/Create", "/TN", TASK_NAME, "/XML", &p, "/F"]);
    let _ = std::fs::remove_file(&path);
    if ok {
        log_info!("scheduler", "registered Windows task '{TASK_NAME}' at {} ({:?})", s.time, s.days);
        Ok(())
    } else {
        log_error!("scheduler", "schtasks /Create failed: {out}");
        Err(out)
    }
}

pub fn unregister() -> Result<(), String> {
    if !is_registered() {
        return Ok(());
    }
    let (ok, out) = util::run_hidden("schtasks.exe", &["/Delete", "/TN", TASK_NAME, "/F"]);
    if ok {
        log_info!("scheduler", "removed Windows task '{TASK_NAME}'");
        Ok(())
    } else {
        Err(out)
    }
}

pub fn is_registered() -> bool {
    util::run_hidden("schtasks.exe", &["/Query", "/TN", TASK_NAME]).0
}

/// Next run (unix seconds, local schedule) — computed locally so it's locale independent.
pub fn next_run(s: &Schedule) -> Option<i64> {
    if !s.enabled {
        return None;
    }
    let (h, m) = parse_time(&s.time);
    let now = Local::now();
    for add in 0..8 {
        let date = now.date_naive() + chrono::Duration::days(add);
        let wd = date.weekday().num_days_from_monday() as u8;
        if !s.days.is_empty() && !s.days.contains(&wd) {
            continue;
        }
        let naive = date.and_hms_opt(h, m, 0)?;
        let dt = Local.from_local_datetime(&naive).single()?;
        if dt > now {
            return Some(dt.timestamp());
        }
    }
    None
}

/// In-app scheduler: is a run due right now?
pub fn due_now(s: &Schedule) -> bool {
    if !s.enabled {
        return false;
    }
    let now = Local::now();
    let today = now.format("%Y-%m-%d").to_string();
    if s.last_run_day == today {
        return false;
    }
    let wd = now.weekday().num_days_from_monday() as u8;
    if !s.days.is_empty() && !s.days.contains(&wd) {
        return false;
    }
    let (h, m) = parse_time(&s.time);
    let mins_now = now.hour() * 60 + now.minute();
    let target = h * 60 + m;
    // fire within a 3 hour window after the scheduled time
    mins_now >= target && mins_now < target + 180
}

pub fn today() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}
