use super::*;
use crate::testutil::TempDir;
use chrono::TimeZone;

#[test]
fn default_backup_path_names_and_env() {
    let now = Local.with_ymd_and_hms(2026, 10, 8, 7, 5, 3).unwrap();
    let db = Path::new("/d/awm.db");
    assert_eq!(
        default_backup_path(db, now, &|_| None),
        Path::new("/d/backups/awm-20261008-070503.dump")
    );
    let elsewhere = |k: &str| (k == "AWM_BACKUP_DIR").then(|| "/e".to_string());
    assert_eq!(
        default_backup_path(db, now, &elsewhere),
        Path::new("/e/awm-20261008-070503.dump")
    );
}

#[test]
fn unique_path_numbers_before_the_extension() {
    let dir = TempDir::new("bk");
    for f in ["awm-1.dump", "awm-1-2.dump", "other"] {
        std::fs::write(dir.path().join(f), "x").unwrap();
    }
    let p = |f: &str| dir.path().join(f);
    assert_eq!(unique_path(&p("awm-1.dump")), p("awm-1-3.dump"));
    assert_eq!(unique_path(&p("awm-2.dump")), p("awm-2.dump"));
    assert_eq!(unique_path(&p("other")), p("other-2"));
}
