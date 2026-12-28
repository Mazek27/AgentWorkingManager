use super::*;
use std::sync::Mutex;

type E = &'static str;
type R<T> = Result<T, sqlx::Error>;

async fn db() -> (Db<E>, Arc<Mutex<Vec<E>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let s = seen.clone();
    let db = pgtest::test_db()
        .await
        .with_sink(move |ev| s.lock().unwrap().extend(ev));
    crate::query("create table t(id bigint generated always as identity primary key, v text)")
        .execute(db.pool())
        .await
        .unwrap();
    (db, seen)
}

async fn count(db: &Db<E>) -> i64 {
    crate::query_scalar("select count(*) from t")
        .fetch_one(db.pool())
        .await
        .unwrap()
}

#[tokio::test]
async fn open_takes_a_postgres_url_only_and_creates_no_file() {
    let file = std::env::temp_dir().join(format!("awm-db-open-{}.db", std::process::id()));
    let sqlite_url = format!("sqlite://{}", file.display());
    for url in ["", ":memory:", file.to_str().unwrap(), &sqlite_url] {
        let Err(sqlx::Error::Configuration(e)) = Db::<E>::open(url).await else {
            panic!("{url:?} was not refused");
        };
        assert!(e.is::<NotPostgresUrl>(), "{url:?}: {e}");
    }
    assert!(!file.exists());
}

#[tokio::test]
async fn events_after_commit_only() {
    let (db, seen) = db().await;
    let ran = Arc::new(Mutex::new(false));
    let r2 = ran.clone();
    let seen2 = seen.clone();
    db.mutate(|tx| {
        Box::pin(async move {
            crate::query("insert into t(v) values ('a')")
                .execute(tx.conn())
                .await?;
            tx.emit("one");
            tx.after_commit(move || *r2.lock().unwrap() = true);
            assert!(
                seen2.lock().unwrap().is_empty(),
                "nothing published inside the transaction"
            );
            R::Ok(())
        })
    })
    .await
    .unwrap();
    assert_eq!(*seen.lock().unwrap(), ["one"]);
    assert!(*ran.lock().unwrap());
    assert_eq!(count(&db).await, 1);
}

#[tokio::test]
async fn rollback_drops_rows_events_and_callbacks() {
    let (db, seen) = db().await;
    let ran = Arc::new(Mutex::new(false));
    let r2 = ran.clone();
    let out: R<()> = db
        .mutate(|tx| {
            Box::pin(async move {
                crate::query("insert into t(v) values ('a')")
                    .execute(tx.conn())
                    .await?;
                tx.emit("one");
                tx.after_commit(move || *r2.lock().unwrap() = true);
                crate::query("insert into nope values (1)")
                    .execute(tx.conn())
                    .await?;
                Ok(())
            })
        })
        .await;
    assert!(out.is_err());
    assert!(seen.lock().unwrap().is_empty());
    assert!(!*ran.lock().unwrap());
    assert_eq!(count(&db).await, 0);
}

#[tokio::test]
async fn nested_rollback_keeps_the_outer_work() {
    let (db, seen) = db().await;
    db.mutate(|tx| {
        Box::pin(async move {
            crate::query("insert into t(v) values ('outer')")
                .execute(tx.conn())
                .await?;
            tx.emit("outer");
            let inner: R<()> = tx
                .nested(|tx| {
                    Box::pin(async move {
                        crate::query("insert into t(v) values ('inner')")
                            .execute(tx.conn())
                            .await?;
                        tx.emit("inner");
                        crate::query("insert into nope values (1)")
                            .execute(tx.conn())
                            .await?;
                        Ok(())
                    })
                })
                .await;
            assert!(inner.is_err());
            tx.nested(|tx| {
                Box::pin(async move {
                    tx.emit("kept");
                    R::Ok(())
                })
            })
            .await?;
            R::Ok(())
        })
    })
    .await
    .unwrap();
    assert_eq!(*seen.lock().unwrap(), ["outer", "kept"]);
    assert_eq!(count(&db).await, 1);
}

#[tokio::test]
async fn probe_sees_an_http_server_and_a_closed_port() {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut s, _) = l.accept().await.unwrap();
        let _ = s.write_all(b"HTTP/1.1 401 Unauthorized\r\n\r\n").await;
    });
    assert!(is_server_running(port, SERVER_PROBE_TIMEOUT).await);
    let free = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let p = free.local_addr().unwrap().port();
    drop(free);
    assert!(!is_server_running(p, SERVER_PROBE_TIMEOUT).await);
}
