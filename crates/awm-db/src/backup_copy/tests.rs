use super::*;
use crate::testutil::TempDir;

fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
    let m: Vec<(String, String)> = pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    move |k: &str| m.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone())
}

fn mk(dir: &TempDir, name: &str) -> PathBuf {
    let f = dir.path().join(name);
    std::fs::write(&f, "data").unwrap();
    f
}

fn sorted(dir: &Path) -> Vec<String> {
    let mut v: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    v.sort();
    v
}

#[test]
fn is_none_when_unset_or_empty() {
    assert!(create_backup_copy(&env(&[]), Default::default()).is_none());
    assert!(create_backup_copy(&env(&[("AWM_BACKUP_COPY", "  ")]), Default::default()).is_none());
}

#[tokio::test]
async fn directory_target_copies_atomically_and_applies_retention_there() {
    let dir = TempDir::new("bc");
    let target = dir.path().join("nas").join("awm");
    std::fs::create_dir_all(&target).unwrap();
    for f in ["awm-20200101-000000.db", "awm-20200102-000000.db"] {
        std::fs::write(target.join(f), "old").unwrap();
    }
    let file = mk(&dir, "awm-20260101-000000.db");
    let t = target.to_string_lossy().to_string();
    // Stand-in for the scheduler's `applyRetention` (AWM-755): keep the 2 newest names.
    let prune: Prune = Box::new(|d| {
        let mut names = sorted(d);
        names.reverse();
        for n in names.into_iter().skip(2) {
            std::fs::remove_file(d.join(n)).map_err(|e| e.to_string())?;
        }
        Ok(())
    });
    let copy = create_backup_copy(
        &env(&[("AWM_BACKUP_COPY", &t)]),
        BackupCopyOptions {
            prune: Some(prune),
            warn: None,
        },
    )
    .unwrap();
    let res = copy.run(&file).await;
    assert_eq!((res.ok, res.target.as_deref()), (true, Some(t.as_str())));
    assert_eq!(
        std::fs::read_to_string(target.join("awm-20260101-000000.db")).unwrap(),
        "data"
    );
    assert_eq!(
        sorted(&target),
        ["awm-20200102-000000.db", "awm-20260101-000000.db"]
    );
}

#[tokio::test]
async fn a_failing_retention_only_warns() {
    let dir = TempDir::new("bc");
    let t = dir.path().join("out").to_string_lossy().to_string();
    let warned = Arc::new(Mutex::new(Vec::<String>::new()));
    let w = warned.clone();
    let copy = create_backup_copy(
        &env(&[("AWM_BACKUP_COPY", &t)]),
        BackupCopyOptions {
            prune: Some(Box::new(|_| Err("EPERM".into()))),
            warn: Some(Box::new(move |m| w.lock().unwrap().push(m.to_string()))),
        },
    )
    .unwrap();
    assert!(copy.run(&mk(&dir, "a.db")).await.ok);
    assert!(warned.lock().unwrap()[0].contains("retention in the copy directory"));
}

#[tokio::test]
async fn directory_target_failure_returns_ok_false_instead_of_failing() {
    let dir = TempDir::new("bc");
    let blocker = mk(&dir, "blocker");
    let t = blocker.join("sub").to_string_lossy().to_string();
    let res = create_backup_copy(&env(&[("AWM_BACKUP_COPY", &t)]), Default::default())
        .unwrap()
        .run(&mk(&dir, "awm-20260101-000000.db"))
        .await;
    assert!(!res.ok);
    assert!(res.error.is_some_and(|e| !e.is_empty()));
}

#[cfg(unix)]
#[tokio::test]
async fn command_substitutes_file_with_a_space_and_sets_env() {
    let dir = TempDir::new("bc");
    let out = dir.path().join("out dir");
    std::fs::create_dir(&out).unwrap();
    let file = dir.path().join("my backup.db");
    std::fs::write(&file, "data").unwrap();
    let q = shell_quote(&out.to_string_lossy());
    let cmd = format!("cp {{file}} {q}/");
    let res = create_backup_copy(&env(&[("AWM_BACKUP_COPY", &cmd)]), Default::default())
        .unwrap()
        .run(&file)
        .await;
    assert!(res.ok, "{res:?}");
    assert!(res.target.unwrap().contains("cp {file}"));
    assert!(out.join("my backup.db").exists());
    let cmd2 = format!("cp \"$AWM_BACKUP_FILE\" {q}/second.db && test -d \"$AWM_BACKUP_DIR\"");
    let res2 = create_backup_copy(&env(&[("AWM_BACKUP_COPY", &cmd2)]), Default::default())
        .unwrap()
        .run(&file)
        .await;
    assert!(res2.ok, "{res2:?}");
    assert!(out.join("second.db").exists());
}

#[cfg(unix)]
#[tokio::test]
async fn command_non_zero_exit_reports_the_output() {
    let dir = TempDir::new("bc");
    let res = create_backup_copy(
        &env(&[("AWM_BACKUP_COPY", "echo no route to host >&2; exit 3")]),
        Default::default(),
    )
    .unwrap()
    .run(&mk(&dir, "a.db"))
    .await;
    assert!(!res.ok);
    let e = res.error.unwrap();
    assert!(
        e.contains("code 3") && e.contains("no route to host"),
        "{e}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn command_timeout_kills_the_command() {
    let dir = TempDir::new("bc");
    let started = std::time::Instant::now();
    let res = create_backup_copy(
        &env(&[
            ("AWM_BACKUP_COPY", "sleep 30"),
            ("AWM_BACKUP_COPY_TIMEOUT_SEC", "0.2"),
        ]),
        Default::default(),
    )
    .unwrap()
    .run(&mk(&dir, "a.db"))
    .await;
    assert!(!res.ok);
    assert!(res.error.unwrap().contains("timed out"));
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn directory_target_detection() {
    assert!(is_directory_target("/mnt/nas/awm"));
    assert!(!is_directory_target("/mnt/my nas"));
    assert!(!is_directory_target("rclone copy {file} remote:"));
    assert!(!is_directory_target("relative/dir"));
}
