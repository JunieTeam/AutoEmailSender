// A file of its own, so that no other test reads the environment while this one changes it.
#![cfg(test)]

#[test]
fn a_changed_time_zone_counts_at_once() {
    for name in ["Asia/Shanghai", "America/New_York"] {
        #[expect(unsafe_code, reason = "setting a variable has no safe form")]
        // SAFETY: this process runs nothing else.
        unsafe {
            std::env::set_var("TZ", name);
        }
        assert_eq!(db::zone().iana_name(), Some(name));
    }
}
