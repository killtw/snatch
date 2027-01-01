use std::{fs, path::PathBuf, time::SystemTime};

use axum::http::{HeaderMap, header};
use ring::rand::{SecureRandom, SystemRandom};
use rusqlite::{Connection, params};
use snatch_api::auth::{Actor, Auth, AuthConfig, Scope};
use snatch_sqlite_migrations::{Migration, migrate};

struct Fixture(PathBuf);

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn reusable_identity_retains_pat_scope_and_tenant() {
    let nonce = SystemTime::UNIX_EPOCH.elapsed().unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("snatch-auth-{}-{nonce}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let fixture = Fixture(dir);
    let path = fixture.0.join("test.db");
    let conn = Connection::open(&path).unwrap();
    migrate(
        &path,
        &[Migration {
            name: "001_baseline.sql",
            sql: include_str!("../../../packages/sqlite-migrations/migrations/001_baseline.sql"),
        }],
    )
    .unwrap();
    conn.execute_batch(
        "INSERT INTO tenants VALUES ('admin'), ('reader');
        INSERT INTO users VALUES ('admin-id', 'admin', 'admin@example.test', 'fixture');
        INSERT INTO tenant_members VALUES ('admin', 'admin-id');
        INSERT INTO single_user_admin (tenant_id, user_id) VALUES ('admin', 'admin-id');",
    )
    .unwrap();

    let config = AuthConfig {
        single_user: false,
        allow_signup: false,
        auto_login: false,
    };
    let multi = Auth::open(&path, config).unwrap();
    let single = Auth::open(
        &path,
        AuthConfig {
            single_user: true,
            auto_login: true,
            ..config
        },
    )
    .unwrap();
    for (tenant_id, scope_name, scope) in [
        ("reader", "read_only", Scope::ReadOnly),
        ("admin", "read_write", Scope::ReadWrite),
    ] {
        let mut bytes = [0; 43];
        SystemRandom::new().fill(&mut bytes).unwrap();
        let token: String = "snatch_"
            .chars()
            .chain(bytes.map(|b| char::from(b'a' + b % 26)))
            .collect();
        let hash = ring::digest::digest(&ring::digest::SHA256, token.as_bytes())
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        conn.execute(
            "INSERT INTO personal_access_tokens (tenant_id, id, name, scope, token_hash)
            VALUES (?1, 'fixture-id', 'fixture', ?2, ?3)",
            params![tenant_id, scope_name, hash],
        )
        .unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            format!("Bearer {token}").parse().unwrap(),
        );

        let expected = Some(Actor::Token {
            tenant_id: tenant_id.to_owned(),
            scope,
        });
        assert_eq!(multi.authenticate(&headers).unwrap(), expected);
        assert_eq!(
            single.authenticate(&headers).unwrap(),
            expected.filter(|_| tenant_id == "admin")
        );
        conn.execute(
            "DELETE FROM personal_access_tokens WHERE tenant_id = ?1",
            [tenant_id],
        )
        .unwrap();
        assert_eq!(multi.authenticate(&headers).unwrap(), None);
        assert_eq!(single.authenticate(&headers).unwrap(), None);
    }
}
