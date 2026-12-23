struct Paths {
    base: &'static str,
    #[cfg(unix)]
    runtime: &'static str,
}

fn scattered() -> Paths {
    #[cfg(unix)]
    let base = "/etc";
    #[cfg(windows)]
    let base = "C:\\";

    #[cfg(not(target_os = "macos"))]
    {
        let _ = base;
    }

    Paths {
        base,
        #[cfg(unix)]
        runtime: "/run",
    }
}

fn arms(value: u8) -> u8 {
    match value {
        #[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
        0 => 1,
        _ => 2,
    }
}

fn feature_gated() -> u8 {
    #[cfg(debug_assertions)]
    let value = 1;
    #[cfg(not(debug_assertions))]
    let value = 2;
    value
}

#[cfg(unix)]
mod platform {
    pub fn name() -> &'static str {
        "unix"
    }
}

#[cfg_attr(dylint_lib = "jesse_lints", expect(platform_cfg_in_fn, reason = "one-off"))]
fn allowed() -> u8 {
    #[cfg(unix)]
    let value = 1;
    value
}

#[cfg(test)]
mod tests {
    fn fixture() -> &'static str {
        #[cfg(unix)]
        let path = "/tmp";
        path
    }
}

fn main() {
    let _ = (scattered().base, arms(0), feature_gated(), platform::name(), allowed());
}
