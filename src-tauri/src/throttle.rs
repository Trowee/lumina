//! CPU limiting for background work.
//!
//! Three layers work together:
//!  * a duty-cycle limiter every worker calls between directories (live-adjustable),
//!  * per-thread priority / background I/O mode,
//!  * Windows 11 EcoQoS ("efficiency mode") per worker thread.

use std::cell::Cell;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::FILETIME;
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentThread, GetProcessTimes, SetPriorityClass, SetProcessInformation,
    SetThreadInformation, SetThreadPriority, ProcessPowerThrottling, ThreadPowerThrottling,
    BELOW_NORMAL_PRIORITY_CLASS, IDLE_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS,
    PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
    PROCESS_POWER_THROTTLING_STATE, THREAD_MODE_BACKGROUND_BEGIN,
    THREAD_POWER_THROTTLING_CURRENT_VERSION, THREAD_POWER_THROTTLING_EXECUTION_SPEED,
    THREAD_POWER_THROTTLING_STATE, THREAD_PRIORITY_BELOW_NORMAL, THREAD_PRIORITY_IDLE,
};

use crate::settings::Performance;

pub fn logical_cores() -> u32 {
    std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(4)
}

pub struct Throttle {
    cpu_limit: AtomicU32,
    threads: AtomicU32,
    cores: u32,
    /// total milliseconds spent sleeping because of the limiter (diagnostics)
    pub slept_ms: AtomicU64,
}

thread_local! {
    static SLICE_START: Cell<Option<Instant>> = const { Cell::new(None) };
}

impl Throttle {
    pub fn new(cpu_limit: u32) -> Self {
        Self {
            cpu_limit: AtomicU32::new(cpu_limit.clamp(5, 100)),
            threads: AtomicU32::new(logical_cores()),
            cores: logical_cores(),
            slept_ms: AtomicU64::new(0),
        }
    }

    pub fn set_limit(&self, pct: u32) {
        self.cpu_limit.store(pct.clamp(5, 100), Ordering::Relaxed);
    }

    pub fn limit(&self) -> u32 {
        self.cpu_limit.load(Ordering::Relaxed)
    }

    pub fn set_threads(&self, n: u32) {
        self.threads.store(n.max(1), Ordering::Relaxed);
    }

    /// Fraction of wall time each worker may be busy.
    pub fn duty(&self) -> f64 {
        let limit = self.cpu_limit.load(Ordering::Relaxed) as f64 / 100.0;
        let threads = self.threads.load(Ordering::Relaxed).max(1) as f64;
        (limit * self.cores as f64 / threads).clamp(0.02, 1.0)
    }

    /// Called by workers between units of work. Sleeps proportionally
    /// so that busy/(busy+sleep) == duty.
    #[inline]
    pub fn tick(&self) {
        let d = self.duty();
        if d >= 0.999 {
            SLICE_START.with(|s| s.set(None));
            return;
        }
        let now = Instant::now();
        SLICE_START.with(|s| match s.get() {
            None => s.set(Some(now)),
            Some(start) => {
                let busy = now.duration_since(start);
                if busy >= Duration::from_millis(6) {
                    let sleep = busy.mul_f64((1.0 - d) / d).min(Duration::from_millis(800));
                    std::thread::sleep(sleep);
                    self.slept_ms
                        .fetch_add(sleep.as_millis() as u64, Ordering::Relaxed);
                    s.set(Some(Instant::now()));
                }
            }
        });
    }
}

/// Apply priority / EcoQoS / background mode to the *current* thread.
/// Used as rayon `start_handler` for worker pools.
pub fn configure_worker_thread(perf: &Performance) {
    unsafe {
        let t = GetCurrentThread();
        if perf.background_io {
            SetThreadPriority(t, THREAD_MODE_BACKGROUND_BEGIN);
        } else {
            match perf.priority.as_str() {
                "idle" => {
                    SetThreadPriority(t, THREAD_PRIORITY_IDLE);
                }
                "below" => {
                    SetThreadPriority(t, THREAD_PRIORITY_BELOW_NORMAL);
                }
                _ => {}
            }
        }
        if perf.eco_qos {
            let state = THREAD_POWER_THROTTLING_STATE {
                Version: THREAD_POWER_THROTTLING_CURRENT_VERSION,
                ControlMask: THREAD_POWER_THROTTLING_EXECUTION_SPEED,
                StateMask: THREAD_POWER_THROTTLING_EXECUTION_SPEED,
            };
            SetThreadInformation(
                t,
                ThreadPowerThrottling,
                &state as *const _ as *const _,
                std::mem::size_of::<THREAD_POWER_THROTTLING_STATE>() as u32,
            );
        }
    }
}

/// Whole-process background mode for headless scheduled runs.
pub fn configure_process_background(eco: bool) {
    unsafe {
        let p = GetCurrentProcess();
        SetPriorityClass(p, IDLE_PRIORITY_CLASS);
        if eco {
            let state = PROCESS_POWER_THROTTLING_STATE {
                Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
                ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
                StateMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
            };
            SetProcessInformation(
                p,
                ProcessPowerThrottling,
                &state as *const _ as *const _,
                std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
            );
        }
    }
}

#[allow(dead_code)]
pub fn set_process_priority(kind: &str) {
    unsafe {
        let class = match kind {
            "idle" => IDLE_PRIORITY_CLASS,
            "below" => BELOW_NORMAL_PRIORITY_CLASS,
            _ => NORMAL_PRIORITY_CLASS,
        };
        SetPriorityClass(GetCurrentProcess(), class);
    }
}

/// Build a rayon pool configured for background work.
pub fn build_pool(perf: &Performance, threads_override: Option<u32>) -> rayon::ThreadPool {
    let n = threads_override
        .filter(|&t| t > 0)
        .unwrap_or(if perf.threads == 0 { logical_cores() } else { perf.threads })
        .clamp(1, 256) as usize;
    let p = perf.clone();
    rayon::ThreadPoolBuilder::new()
        .num_threads(n)
        .stack_size(8 * 1024 * 1024)
        .thread_name(|i| format!("lumina-worker-{i}"))
        .start_handler(move |_| configure_worker_thread(&p))
        .build()
        .expect("thread pool")
}

/// Process CPU usage sampler (percentage of the whole machine).
pub struct CpuSampler {
    last_wall: Instant,
    last_cpu: u64,
}

fn ft(ft: &FILETIME) -> u64 {
    ((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64
}

pub fn process_cpu_100ns() -> u64 {
    unsafe {
        let mut c = std::mem::zeroed();
        let mut e = std::mem::zeroed();
        let mut k = std::mem::zeroed();
        let mut u = std::mem::zeroed();
        if GetProcessTimes(GetCurrentProcess(), &mut c, &mut e, &mut k, &mut u) != 0 {
            ft(&k) + ft(&u)
        } else {
            0
        }
    }
}

impl CpuSampler {
    pub fn new() -> Self {
        Self {
            last_wall: Instant::now(),
            last_cpu: process_cpu_100ns(),
        }
    }

    pub fn sample(&mut self) -> f64 {
        let now = Instant::now();
        let cpu = process_cpu_100ns();
        let wall = now.duration_since(self.last_wall).as_secs_f64();
        let used = (cpu.saturating_sub(self.last_cpu)) as f64 / 10_000_000.0;
        self.last_wall = now;
        self.last_cpu = cpu;
        if wall <= 0.0 {
            return 0.0;
        }
        (used / (wall * logical_cores() as f64) * 100.0).clamp(0.0, 100.0)
    }
}
