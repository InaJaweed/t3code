use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostThermalSample {
    pub temperature_celsius: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thermal_state: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub throttled: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostGpuSample {
    pub name: String,
    pub utilization: Option<f64>,
    pub memory_used_bytes: Option<u64>,
    pub memory_total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature_celsius: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unified_memory: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct HostSensorsReading {
    pub thermal: Option<HostThermalSample>,
    pub gpus: Vec<HostGpuSample>,
}

#[cfg(any(target_os = "windows", test))]
mod windows_parsers {
    use super::{HostGpuSample, HostThermalSample};
    use std::collections::HashMap;

    const MAX_LABEL_BYTES: usize = 128;
    const IGPU_APERTURE_MAX_BYTES: u64 = 512 * 1024 * 1024;

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
    pub(super) struct GpuLuid {
        pub(super) high: u32,
        pub(super) low: u32,
    }

    #[derive(Debug, Clone, Default, PartialEq)]
    pub(super) struct WindowsThermalZoneInput {
        pub(super) instance: String,
        pub(super) high_precision_dk: Option<f64>,
        pub(super) temperature_k: Option<f64>,
        pub(super) throttle_reasons: Option<i64>,
    }

    #[derive(Debug, Clone, PartialEq)]
    pub(super) struct WindowsDxgiAdapter {
        pub(super) name: String,
        pub(super) luid: GpuLuid,
        pub(super) dedicated_video_memory: u64,
        pub(super) shared_system_memory: u64,
    }

    fn sanitize_string(raw: &str) -> Option<String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        if trimmed.len() <= MAX_LABEL_BYTES {
            return Some(trimmed.to_owned());
        }
        let mut boundary = MAX_LABEL_BYTES;
        while !trimmed.is_char_boundary(boundary) {
            boundary = boundary.saturating_sub(1);
        }
        let truncated = trimmed[..boundary].trim();
        (!truncated.is_empty()).then(|| truncated.to_owned())
    }

    fn sanitize_temperature_c(value: f64, min_exclusive: f64) -> Option<f64> {
        if !value.is_finite() || value <= min_exclusive || value >= 150.0 {
            return None;
        }
        let rounded = (value * 10.0).round() / 10.0;
        (rounded > min_exclusive && rounded < 150.0).then_some(rounded)
    }

    fn sanitize_utilization_percent(percent: f64) -> Option<f64> {
        if !percent.is_finite() || percent < 0.0 {
            return None;
        }
        let fraction = (percent / 100.0).clamp(0.0, 1.0);
        Some((fraction * 10_000.0).round() / 10_000.0)
    }

    fn windows_thermal_zone_priority(instance: &str) -> Option<u8> {
        let lower = instance.to_ascii_lowercase();
        if [
            "bat", "chg", "wifi", "wlan", "wwan", "gpu", "nvme", "skin", "ambient", "chassis",
            "dimm", "ddr",
        ]
        .iter()
        .any(|excluded| lower.contains(excluded))
        {
            return None;
        }
        if [
            "cpu", "pkg", "proc", "core", "soc", "tctl", "tdie", "tz0", "thrm",
        ]
        .iter()
        .any(|preferred| lower.contains(preferred))
        {
            return Some(2);
        }
        Some(1)
    }

    /// Selects the best plausible CPU/SoC thermal zone from Windows PDH `\Thermal Zone Information(*)`.
    /// Rejects bogus/stub readings (`<= 5°C`, `>= 150°C`, non-finite) and only counts throttle
    /// reasons from zones with a valid temperature reading.
    pub(super) fn select_windows_thermal_zone(
        zones: &[WindowsThermalZoneInput],
    ) -> Option<HostThermalSample> {
        let mut best: Option<(u8, bool, f64, Option<String>)> = None;
        let mut any_throttled = false;

        for zone in zones {
            let Some(priority) = windows_thermal_zone_priority(&zone.instance) else {
                continue;
            };
            let high_precision = zone
                .high_precision_dk
                .and_then(|dk| sanitize_temperature_c(dk / 10.0 - 273.15, 5.0));
            let coarse = zone
                .temperature_k
                .and_then(|k| sanitize_temperature_c(k - 273.15, 5.0));
            let (is_high_precision, temp_c) = match (high_precision, coarse) {
                (Some(c), _) => (true, c),
                (None, Some(c)) => (false, c),
                (None, None) => continue,
            };
            if zone.throttle_reasons.is_some_and(|reasons| reasons > 0) {
                any_throttled = true;
            }
            let candidate = (
                priority,
                is_high_precision,
                temp_c,
                sanitize_string(&zone.instance),
            );
            let replace = match &best {
                None => true,
                Some((best_prio, best_hp, best_temp, _)) => {
                    (priority, is_high_precision) > (*best_prio, *best_hp)
                        || ((priority, is_high_precision) == (*best_prio, *best_hp)
                            && temp_c > *best_temp)
                }
            };
            if replace {
                best = Some(candidate);
            }
        }

        best.map(|(_, _, temp_c, label)| HostThermalSample {
            temperature_celsius: Some(temp_c),
            label,
            thermal_state: None,
            throttled: any_throttled.then_some(true),
        })
    }

    fn parse_hex_u32(token: &str) -> Option<u32> {
        let hex = token
            .strip_prefix("0x")
            .or_else(|| token.strip_prefix("0X"))?;
        u32::from_str_radix(hex, 16).ok()
    }

    /// Zero-allocation parser for `luid_0xHHHH_0xLLLL` segments in PDH GPU instance names.
    pub(super) fn parse_windows_gpu_luid(instance: &str) -> Option<GpuLuid> {
        let mut parts = instance.split('_');
        while let Some(part) = parts.next() {
            if part.eq_ignore_ascii_case("luid") {
                let high = parse_hex_u32(parts.next()?)?;
                let low = parse_hex_u32(parts.next()?)?;
                return Some(GpuLuid { high, low });
            }
        }
        None
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
    struct GpuEngineKey<'a> {
        luid: GpuLuid,
        phys: &'a str,
        eng: &'a str,
    }

    /// Zero-allocation parser for PDH GPU Engine instance names:
    /// `pid_<P>_luid_0x<H>_0x<L>_phys_<PH>_eng_<E>_engtype_<TYPE>`.
    fn parse_windows_gpu_engine_key<'a>(instance: &'a str) -> Option<GpuEngineKey<'a>> {
        let mut luid = None;
        let mut phys = "0";
        let mut eng = "0";
        let mut parts = instance.split('_');

        while let Some(token) = parts.next() {
            if token.eq_ignore_ascii_case("luid") {
                let high = parse_hex_u32(parts.next()?)?;
                let low = parse_hex_u32(parts.next()?)?;
                luid = Some(GpuLuid { high, low });
            } else if token.eq_ignore_ascii_case("phys") {
                if let Some(value) = parts.next() {
                    phys = value;
                }
            } else if token.eq_ignore_ascii_case("eng") {
                if let Some(value) = parts.next() {
                    eng = value;
                }
            } else if token.eq_ignore_ascii_case("engtype") {
                break;
            }
        }

        Some(GpuEngineKey {
            luid: luid?,
            phys,
            eng,
        })
    }

    /// Aggregates Windows PDH `\GPU Engine(*)\Utilization Percentage` using Task Manager semantics:
    /// sum across processes sharing the exact physical engine `(luid, phys, eng)`, then report
    /// the busiest individual engine per adapter LUID, clamped to `[0.0, 1.0]`.
    pub(super) fn aggregate_windows_gpu_utilization(
        items: &[(String, f64)],
    ) -> HashMap<GpuLuid, f64> {
        let mut per_engine: HashMap<GpuEngineKey<'_>, f64> = HashMap::new();
        for (instance, value) in items {
            if !value.is_finite() || *value < 0.0 {
                continue;
            }
            let Some(key) = parse_windows_gpu_engine_key(instance) else {
                continue;
            };
            *per_engine.entry(key).or_insert(0.0) += *value;
        }

        let mut busiest_by_luid: HashMap<GpuLuid, f64> = HashMap::new();
        for (key, percent_sum) in per_engine {
            let Some(fraction) = sanitize_utilization_percent(percent_sum) else {
                continue;
            };
            busiest_by_luid
                .entry(key.luid)
                .and_modify(|current| {
                    if fraction > *current {
                        *current = fraction;
                    }
                })
                .or_insert(fraction);
        }
        busiest_by_luid
    }

    /// Aggregates Windows PDH `\GPU Adapter Memory(*)\Dedicated Usage` by adapter LUID.
    pub(super) fn aggregate_windows_gpu_memory(items: &[(String, i64)]) -> HashMap<GpuLuid, u64> {
        let mut by_luid: HashMap<GpuLuid, u64> = HashMap::new();
        for (instance, bytes) in items {
            if *bytes < 0 {
                continue;
            }
            let Some(luid) = parse_windows_gpu_luid(instance) else {
                continue;
            };
            let value = *bytes as u64;
            by_luid
                .entry(luid)
                .and_modify(|current| {
                    *current = (*current).saturating_add(value);
                })
                .or_insert(value);
        }
        by_luid
    }

    fn is_unified_adapter(adapter: &WindowsDxgiAdapter) -> bool {
        adapter.dedicated_video_memory == 0
            || (adapter.dedicated_video_memory <= IGPU_APERTURE_MAX_BYTES
                && adapter.shared_system_memory > adapter.dedicated_video_memory.saturating_mul(4))
    }

    pub(super) fn build_windows_gpu_samples(
        adapters: &[WindowsDxgiAdapter],
        utilization_by_luid: &HashMap<GpuLuid, f64>,
        dedicated_used_by_luid: &HashMap<GpuLuid, u64>,
    ) -> Vec<HostGpuSample> {
        let mut gpus = Vec::new();
        for adapter in adapters {
            let Some(name) = sanitize_string(&adapter.name) else {
                continue;
            };
            let utilization = utilization_by_luid.get(&adapter.luid).copied();
            if is_unified_adapter(adapter) {
                let Some(util) = utilization else {
                    continue;
                };
                gpus.push(HostGpuSample {
                    name,
                    utilization: Some(util),
                    memory_used_bytes: None,
                    memory_total_bytes: None,
                    temperature_celsius: None,
                    unified_memory: Some(true),
                });
                continue;
            }

            let total = adapter.dedicated_video_memory;
            let used = dedicated_used_by_luid
                .get(&adapter.luid)
                .copied()
                .map(|bytes| bytes.min(total));
            if utilization.is_none() && used.is_none() {
                continue;
            }
            gpus.push(HostGpuSample {
                name,
                utilization,
                memory_used_bytes: used,
                memory_total_bytes: used.map(|_| total),
                temperature_celsius: None,
                unified_memory: None,
            });
        }
        gpus
    }
}

#[cfg(target_os = "macos")]
mod platform_sensors {
    use super::{HostSensorsReading, HostThermalSample};

    unsafe extern "C" {
        fn t3_macos_thermal_state() -> i32;
    }

    pub fn sample_macos() -> HostSensorsReading {
        let thermal_state = match unsafe { t3_macos_thermal_state() } {
            0 => Some("nominal"),
            1 => Some("fair"),
            2 => Some("serious"),
            3 => Some("critical"),
            _ => None,
        };
        HostSensorsReading {
            thermal: thermal_state.map(|state| HostThermalSample {
                temperature_celsius: None,
                label: None,
                thermal_state: Some(state),
                throttled: None,
            }),
            gpus: Vec::new(),
        }
    }
}

#[cfg(target_os = "windows")]
mod platform_sensors {
    use super::HostSensorsReading;
    use super::windows_parsers::{
        GpuLuid, WindowsDxgiAdapter, WindowsThermalZoneInput, aggregate_windows_gpu_memory,
        aggregate_windows_gpu_utilization, build_windows_gpu_samples, select_windows_thermal_zone,
    };
    use std::collections::HashMap;
    use std::thread;
    use std::time::{Duration, Instant};
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_ERROR_NOT_FOUND, IDXGIFactory1,
    };
    use windows::Win32::System::Performance::{
        PDH_CSTATUS_NEW_DATA, PDH_CSTATUS_VALID_DATA, PDH_FMT, PDH_FMT_COUNTERVALUE_ITEM_W,
        PDH_FMT_DOUBLE, PDH_FMT_LARGE, PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA,
        PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
        PdhOpenQueryW,
    };
    use windows::core::{PCWSTR, w};

    const PDH_FMT_NOCAP100: u32 = 0x0000_8000;
    const PDH_MAX_BUFFER_BYTES: usize = 4 * 1024 * 1024;
    const PDH_RESIZE_ATTEMPTS: usize = 3;
    const PDH_PRIME_DELAY: Duration = Duration::from_millis(300);
    const PDH_STALE_AFTER: Duration = Duration::from_secs(60);
    const PDH_OPEN_COOLDOWN: Duration = Duration::from_secs(60);

    struct PdhSession {
        query: PDH_HQUERY,
        thermal_high_precision: Option<PDH_HCOUNTER>,
        thermal_temp: Option<PDH_HCOUNTER>,
        thermal_throttle: Option<PDH_HCOUNTER>,
        gpu_engine_util: Option<PDH_HCOUNTER>,
        gpu_dedicated_mem: Option<PDH_HCOUNTER>,
        dxgi_factory: Option<IDXGIFactory1>,
        adapters: Vec<WindowsDxgiAdapter>,
        scratch_buffer: Vec<u64>,
        last_collected_at: Instant,
    }

    impl Drop for PdhSession {
        fn drop(&mut self) {
            if !self.query.is_invalid() {
                unsafe {
                    let _ = PdhCloseQuery(self.query);
                }
            }
        }
    }

    impl PdhSession {
        fn open() -> Option<Self> {
            let mut query = PDH_HQUERY::default();
            if unsafe { PdhOpenQueryW(PCWSTR::null(), 0, &mut query) } != 0 || query.is_invalid() {
                return None;
            }
            let add = |path: PCWSTR| -> Option<PDH_HCOUNTER> {
                let mut counter = PDH_HCOUNTER::default();
                let status = unsafe { PdhAddEnglishCounterW(query, path, 0, &mut counter) };
                (status == 0 && !counter.is_invalid()).then_some(counter)
            };
            let thermal_high_precision = add(w!(
                "\\Thermal Zone Information(*)\\High Precision Temperature"
            ));
            let thermal_temp = add(w!("\\Thermal Zone Information(*)\\Temperature"));
            let thermal_throttle = add(w!("\\Thermal Zone Information(*)\\Throttle Reasons"));
            let gpu_engine_util = add(w!("\\GPU Engine(*)\\Utilization Percentage"));
            let gpu_dedicated_mem = add(w!("\\GPU Adapter Memory(*)\\Dedicated Usage"));

            if thermal_high_precision.is_none()
                && thermal_temp.is_none()
                && thermal_throttle.is_none()
                && gpu_engine_util.is_none()
                && gpu_dedicated_mem.is_none()
            {
                unsafe {
                    let _ = PdhCloseQuery(query);
                }
                return None;
            }

            // Prime rate counters on the dedicated worker thread so the first poll has GPU %.
            if unsafe { PdhCollectQueryData(query) } != 0 {
                unsafe {
                    let _ = PdhCloseQuery(query);
                }
                return None;
            }
            if gpu_engine_util.is_some() {
                thread::sleep(PDH_PRIME_DELAY);
            }

            let (dxgi_factory, adapters) = enumerate_dxgi_adapters();
            Some(Self {
                query,
                thermal_high_precision,
                thermal_temp,
                thermal_throttle,
                gpu_engine_util,
                gpu_dedicated_mem,
                dxgi_factory,
                adapters,
                scratch_buffer: Vec::new(),
                last_collected_at: Instant::now(),
            })
        }
    }

    fn read_pdh_array<T>(
        counter: PDH_HCOUNTER,
        format: PDH_FMT,
        scratch: &mut Vec<u64>,
        extract: impl Fn(&PDH_FMT_COUNTERVALUE_ITEM_W) -> Option<T>,
    ) -> Vec<(String, T)> {
        for _ in 0..PDH_RESIZE_ATTEMPTS {
            // Microsoft requires `lpdwBufferSize == 0` when querying required size with a null buffer.
            let mut buffer_size: u32 = 0;
            let mut item_count: u32 = 0;
            let status = unsafe {
                PdhGetFormattedCounterArrayW(
                    counter,
                    format,
                    &mut buffer_size,
                    &mut item_count,
                    None,
                )
            };
            if status != PDH_MORE_DATA || buffer_size == 0 {
                return Vec::new();
            }
            let bytes = buffer_size as usize;
            if bytes > PDH_MAX_BUFFER_BYTES {
                return Vec::new();
            }
            let words = bytes.div_ceil(std::mem::size_of::<u64>());
            if scratch.len() < words {
                scratch.resize(words, 0);
            }
            let mut actual_size = (words * std::mem::size_of::<u64>()) as u32;
            let mut actual_count = 0u32;
            let status = unsafe {
                PdhGetFormattedCounterArrayW(
                    counter,
                    format,
                    &mut actual_size,
                    &mut actual_count,
                    Some(scratch.as_mut_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>()),
                )
            };
            if status == PDH_MORE_DATA {
                continue;
            }
            if status != 0 {
                return Vec::new();
            }
            let max_items = (words * std::mem::size_of::<u64>())
                / std::mem::size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>();
            let count = (actual_count as usize).min(max_items);
            let items = unsafe {
                std::slice::from_raw_parts(
                    scratch.as_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>(),
                    count,
                )
            };
            let mut out = Vec::with_capacity(count);
            for item in items {
                let cstatus = item.FmtValue.CStatus;
                if cstatus != PDH_CSTATUS_VALID_DATA && cstatus != PDH_CSTATUS_NEW_DATA {
                    continue;
                }
                if item.szName.is_null() {
                    continue;
                }
                let name = String::from_utf16_lossy(unsafe { item.szName.as_wide() });
                if let Some(value) = extract(item) {
                    out.push((name, value));
                }
            }
            return out;
        }
        Vec::new()
    }

    fn read_pdh_doubles(
        counter: Option<PDH_HCOUNTER>,
        scratch: &mut Vec<u64>,
    ) -> Vec<(String, f64)> {
        let Some(counter) = counter else {
            return Vec::new();
        };
        read_pdh_array(
            counter,
            PDH_FMT(PDH_FMT_DOUBLE.0 | PDH_FMT_NOCAP100),
            scratch,
            |item| Some(unsafe { item.FmtValue.Anonymous.doubleValue }),
        )
    }

    fn read_pdh_large(counter: Option<PDH_HCOUNTER>, scratch: &mut Vec<u64>) -> Vec<(String, i64)> {
        let Some(counter) = counter else {
            return Vec::new();
        };
        read_pdh_array(
            counter,
            PDH_FMT(PDH_FMT_LARGE.0 | PDH_FMT_NOCAP100),
            scratch,
            |item| Some(unsafe { item.FmtValue.Anonymous.largeValue }),
        )
    }

    fn enumerate_dxgi_adapters() -> (Option<IDXGIFactory1>, Vec<WindowsDxgiAdapter>) {
        let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else {
            return (None, Vec::new());
        };
        let mut adapters = Vec::new();
        for index in 0..32u32 {
            match unsafe { factory.EnumAdapters1(index) } {
                Ok(adapter) => {
                    let Ok(desc) = (unsafe { adapter.GetDesc1() }) else {
                        continue;
                    };
                    if (desc.Flags & (DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32)) != 0 {
                        continue;
                    }
                    let name_len = desc
                        .Description
                        .iter()
                        .position(|&unit| unit == 0)
                        .unwrap_or(desc.Description.len());
                    let name = String::from_utf16_lossy(&desc.Description[..name_len]);
                    adapters.push(WindowsDxgiAdapter {
                        name,
                        luid: GpuLuid {
                            high: desc.AdapterLuid.HighPart as u32,
                            low: desc.AdapterLuid.LowPart,
                        },
                        dedicated_video_memory: desc.DedicatedVideoMemory as u64,
                        shared_system_memory: desc.SharedSystemMemory as u64,
                    });
                }
                Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(_) => break,
            }
        }
        (Some(factory), adapters)
    }

    pub struct WindowsSensorSampler {
        session: Option<PdhSession>,
        open_cooldown_until: Option<Instant>,
    }

    impl WindowsSensorSampler {
        pub fn new() -> Self {
            Self {
                session: None,
                open_cooldown_until: None,
            }
        }

        pub fn sample(&mut self) -> HostSensorsReading {
            let now = Instant::now();
            if self.session.as_ref().is_some_and(|s| {
                now.saturating_duration_since(s.last_collected_at) > PDH_STALE_AFTER
            }) {
                self.session = None;
            }
            if self.session.is_none() {
                if self.open_cooldown_until.is_some_and(|until| now < until) {
                    return HostSensorsReading::default();
                }
                self.session = PdhSession::open();
                if self.session.is_none() {
                    self.open_cooldown_until = Some(now + PDH_OPEN_COOLDOWN);
                    return HostSensorsReading::default();
                }
                self.open_cooldown_until = None;
            }
            let Some(session) = self.session.as_mut() else {
                return HostSensorsReading::default();
            };

            if unsafe { PdhCollectQueryData(session.query) } != 0 {
                self.session = None;
                return HostSensorsReading::default();
            }
            session.last_collected_at = Instant::now();

            if session
                .dxgi_factory
                .as_ref()
                .is_none_or(|factory| unsafe { !factory.IsCurrent().as_bool() })
            {
                let (factory, adapters) = enumerate_dxgi_adapters();
                session.dxgi_factory = factory;
                session.adapters = adapters;
            }

            let mut thermal_by_instance: HashMap<String, WindowsThermalZoneInput> = HashMap::new();
            for (instance, value) in
                read_pdh_doubles(session.thermal_high_precision, &mut session.scratch_buffer)
            {
                thermal_by_instance
                    .entry(instance)
                    .or_default()
                    .high_precision_dk = Some(value);
            }
            for (instance, value) in
                read_pdh_doubles(session.thermal_temp, &mut session.scratch_buffer)
            {
                thermal_by_instance
                    .entry(instance)
                    .or_default()
                    .temperature_k = Some(value);
            }
            for (instance, value) in
                read_pdh_large(session.thermal_throttle, &mut session.scratch_buffer)
            {
                thermal_by_instance
                    .entry(instance)
                    .or_default()
                    .throttle_reasons = Some(value);
            }
            let thermal_inputs = thermal_by_instance
                .into_iter()
                .map(|(instance, mut zone)| {
                    zone.instance = instance;
                    zone
                })
                .collect::<Vec<_>>();
            let thermal = select_windows_thermal_zone(&thermal_inputs);

            let dedicated_mem = aggregate_windows_gpu_memory(&read_pdh_large(
                session.gpu_dedicated_mem,
                &mut session.scratch_buffer,
            ));
            let gpu_util = aggregate_windows_gpu_utilization(&read_pdh_doubles(
                session.gpu_engine_util,
                &mut session.scratch_buffer,
            ));
            let gpus = build_windows_gpu_samples(&session.adapters, &gpu_util, &dedicated_mem);

            HostSensorsReading { thermal, gpus }
        }
    }
}

#[cfg(target_os = "windows")]
pub use platform_sensors::WindowsSensorSampler;
#[cfg(target_os = "macos")]
pub use platform_sensors::sample_macos;

#[cfg(test)]
mod tests {
    use super::windows_parsers::*;
    use std::collections::HashMap;

    #[test]
    fn filters_windows_stub_temperatures_and_ignores_throttling_from_invalid_or_excluded_zones() {
        let zones = vec![
            WindowsThermalZoneInput {
                instance: r"\_TZ.BAT0".to_owned(),
                high_precision_dk: Some(3050.0),
                temperature_k: None,
                throttle_reasons: Some(1),
            },
            WindowsThermalZoneInput {
                instance: r"\_TZ.TZ00".to_owned(),
                high_precision_dk: Some(2732.0), // 0.05°C stub -> rejected
                temperature_k: None,
                throttle_reasons: Some(4), // stub zone throttle must be ignored
            },
            WindowsThermalZoneInput {
                instance: r"\_TZ.CPUZ".to_owned(),
                high_precision_dk: Some(3384.0), // 65.25°C -> 65.3°C
                temperature_k: Some(338.0),
                throttle_reasons: Some(0),
            },
        ];

        let reading = select_windows_thermal_zone(&zones).expect("valid CPU zone");
        assert_eq!(reading.temperature_celsius, Some(65.3));
        assert_eq!(reading.label.as_deref(), Some(r"\_TZ.CPUZ"));
        assert_eq!(reading.throttled, None);

        let throttled = select_windows_thermal_zone(&[WindowsThermalZoneInput {
            instance: r"\_TZ.CPUZ".to_owned(),
            high_precision_dk: Some(3550.0),
            temperature_k: None,
            throttle_reasons: Some(2),
        }])
        .expect("throttled CPU zone");
        assert_eq!(throttled.throttled, Some(true));
    }

    #[test]
    fn returns_none_when_all_windows_thermal_zones_are_bogus() {
        let zones = vec![
            WindowsThermalZoneInput {
                instance: r"\_TZ.TZ00".to_owned(),
                high_precision_dk: Some(0.0),
                temperature_k: Some(273.0),
                throttle_reasons: None,
            },
            WindowsThermalZoneInput {
                instance: r"\_TZ.TZ01".to_owned(),
                high_precision_dk: Some(5000.0),
                temperature_k: Some(f64::NAN),
                throttle_reasons: None,
            },
        ];

        assert_eq!(select_windows_thermal_zone(&zones), None);
    }

    #[test]
    fn aggregates_windows_gpu_engine_utilization_by_exact_physical_engine() {
        let luid = GpuLuid {
            high: 0x0000_0000,
            low: 0x0001_2345,
        };
        let items = vec![
            (
                "pid_100_luid_0x00000000_0x00012345_phys_0_eng_0_engtype_3D".to_owned(),
                35.0,
            ),
            (
                "pid_200_luid_0x00000000_0x00012345_phys_0_eng_0_engtype_3D".to_owned(),
                25.0,
            ),
            (
                "pid_300_luid_0x00000000_0x00012345_phys_0_eng_1_engtype_3D".to_owned(),
                60.0,
            ),
            (
                "pid_400_luid_0x00000000_0x00012345_phys_0_eng_2_engtype_Copy".to_owned(),
                72.5,
            ),
            (
                "pid_500_luid_0x00000000_0x00099999_phys_0_eng_0_engtype_3D".to_owned(),
                0.0,
            ),
        ];

        let util = aggregate_windows_gpu_utilization(&items);
        assert_eq!(util.get(&luid), Some(&0.725));
        assert_eq!(
            util.get(&GpuLuid {
                high: 0,
                low: 0x99999,
            }),
            Some(&0.0)
        );
    }

    #[test]
    fn classifies_small_igpu_bios_apertures_as_unified_and_preserves_discrete_vram() {
        let luid_discrete = GpuLuid {
            high: 0,
            low: 0x1001,
        };
        let luid_igpu = GpuLuid {
            high: 0,
            low: 0x2002,
        };
        let luid_empty = GpuLuid {
            high: 0,
            low: 0x3003,
        };
        let adapters = vec![
            WindowsDxgiAdapter {
                name: "AMD Radeon RX 7900 XTX".to_owned(),
                luid: luid_discrete,
                dedicated_video_memory: 24 * 1024 * 1024 * 1024,
                shared_system_memory: 16 * 1024 * 1024 * 1024,
            },
            WindowsDxgiAdapter {
                name: "Intel(R) Iris(R) Xe Graphics".to_owned(),
                luid: luid_igpu,
                dedicated_video_memory: 128 * 1024 * 1024, // 128 MiB BIOS carve-out
                shared_system_memory: 8 * 1024 * 1024 * 1024,
            },
            WindowsDxgiAdapter {
                name: "Unreadable Adapter".to_owned(),
                luid: luid_empty,
                dedicated_video_memory: 0,
                shared_system_memory: 0,
            },
        ];

        let util = HashMap::from([(luid_igpu, 0.12)]);
        let mem = HashMap::from([
            (luid_discrete, 8 * 1024 * 1024 * 1024),
            (luid_igpu, 120 * 1024 * 1024),
        ]);
        let gpus = build_windows_gpu_samples(&adapters, &util, &mem);

        assert_eq!(gpus.len(), 2);
        assert_eq!(gpus[0].name, "AMD Radeon RX 7900 XTX");
        assert_eq!(gpus[0].memory_used_bytes, Some(8 * 1024 * 1024 * 1024));
        assert_eq!(gpus[0].memory_total_bytes, Some(24 * 1024 * 1024 * 1024));
        assert_eq!(gpus[0].unified_memory, None);

        assert_eq!(gpus[1].name, "Intel(R) Iris(R) Xe Graphics");
        assert_eq!(gpus[1].utilization, Some(0.12));
        assert_eq!(gpus[1].memory_used_bytes, None);
        assert_eq!(gpus[1].memory_total_bytes, None);
        assert_eq!(gpus[1].unified_memory, Some(true));
    }

    #[test]
    fn aggregates_windows_gpu_memory_by_luid_and_ignores_negative_values() {
        let luid = GpuLuid {
            high: 0,
            low: 0x1001,
        };
        let items = vec![
            (
                "luid_0x00000000_0x00001001_phys_0".to_owned(),
                2 * 1024 * 1024 * 1024i64,
            ),
            (
                "luid_0x00000000_0x00001001_phys_1".to_owned(),
                1024 * 1024 * 1024i64,
            ),
            ("luid_0x00000000_0x00001001_phys_2".to_owned(), -512i64),
            ("malformed_instance".to_owned(), 4096i64),
        ];

        let mem = aggregate_windows_gpu_memory(&items);
        assert_eq!(mem.get(&luid), Some(&(3 * 1024 * 1024 * 1024)));
        assert_eq!(mem.len(), 1);
    }
}
