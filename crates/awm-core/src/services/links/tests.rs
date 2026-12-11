//! Ported from `links.test.ts` plus merge cases for `mergeFiles` / `mergeCommits` / `mergePrs`.

use super::*;

fn r(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

const WIN: &str = "C:\\Users\\me\\repo";
const POSIX: &str = "/home/me/repo";

fn nf(p: &str, root: &str) -> String {
    normalize_file(p, &r(&[root]))
}

// Ported from links.test.ts "makes Windows paths under rootPath relative (case-insensitive drive, either separator)"
#[test]
fn windows_paths_become_relative() {
    assert_eq!(
        nf("C:\\Users\\me\\repo\\packages\\x.ts", WIN),
        "packages/x.ts"
    );
    assert_eq!(nf("c:/users/ME/repo/packages/x.ts", WIN), "packages/x.ts");
    assert_eq!(
        nf("C:\\Users\\me\\repo\\docs\\", &format!("{WIN}\\")),
        "docs"
    );
}

// Ported from links.test.ts "makes POSIX paths under rootPath relative (case-sensitive)"
#[test]
fn posix_paths_become_relative() {
    assert_eq!(nf("/home/me/repo/src/a.ts", POSIX), "src/a.ts");
    assert_eq!(
        nf("/HOME/me/repo/src/a.ts", POSIX),
        "/HOME/me/repo/src/a.ts"
    );
}

// Ported from links.test.ts "strips a .claude/worktrees/<name>/ segment directly under rootPath"
#[test]
fn worktree_segment_is_stripped() {
    assert_eq!(
        nf(
            "C:\\Users\\me\\repo\\.claude\\worktrees\\foo\\packages\\x.ts",
            WIN
        ),
        "packages/x.ts"
    );
    assert_eq!(
        nf(
            "c:/users/me/repo/.Claude/Worktrees/agent-1/packages/x.ts",
            WIN
        ),
        "packages/x.ts"
    );
    assert_eq!(
        nf("/home/me/repo/.claude/worktrees/foo/src/a.ts", POSIX),
        "src/a.ts"
    );
    assert_eq!(
        nf("/home/me/repo/.Claude/worktrees/foo/src/a.ts", POSIX),
        ".Claude/worktrees/foo/src/a.ts"
    );
}

// Ported from links.test.ts "keeps worktree-like paths that are not a file in a worktree directly under rootPath"
#[test]
fn worktree_like_paths_are_kept() {
    assert_eq!(
        nf("/home/me/repo/.claude/worktrees/foo", POSIX),
        ".claude/worktrees/foo"
    );
    assert_eq!(
        nf("/home/me/repo/.claude/worktrees/foo/", POSIX),
        ".claude/worktrees/foo"
    );
    assert_eq!(
        nf("/home/me/repo/sub/.claude/worktrees/foo/a.ts", POSIX),
        "sub/.claude/worktrees/foo/a.ts"
    );
    assert_eq!(
        nf(".claude/worktrees/foo/a.ts", POSIX),
        ".claude/worktrees/foo/a.ts"
    );
    assert_eq!(nf(".claude/settings.json", POSIX), ".claude/settings.json");
}

// Ported from links.test.ts "keeps paths outside rootPath, and everything when rootPath is null"
#[test]
fn outside_paths_are_kept() {
    assert_eq!(
        nf("/home/me/other/.claude/worktrees/foo/a.ts", POSIX),
        "/home/me/other/.claude/worktrees/foo/a.ts"
    );
    assert_eq!(nf("D:\\other\\x.ts", WIN), "D:/other/x.ts");
    assert_eq!(
        nf("/home/me/repository/a.ts", POSIX),
        "/home/me/repository/a.ts"
    );
    assert_eq!(
        normalize_file("C:\\Users\\me\\repo\\.claude\\worktrees\\foo\\a.ts", &[]),
        "C:/Users/me/repo/.claude/worktrees/foo/a.ts"
    );
}

// Ported from links.test.ts "does not relativise against a broken rootPath without separators"
#[test]
fn broken_root_is_ignored() {
    assert_eq!(
        nf("C:\\Users\\me\\repo\\a.ts", "C:Usersmerepo"),
        "C:/Users/me/repo/a.ts"
    );
}

// Ported from links.test.ts "tries every root and uses the longest match"
#[test]
fn longest_root_wins() {
    let roots = r(&[WIN, POSIX, "/home/me"]);
    assert_eq!(normalize_file("/home/me/repo/src/a.ts", &roots), "src/a.ts");
    assert_eq!(
        normalize_file("c:\\users\\me\\repo\\.claude\\worktrees\\w\\b.ts", &roots),
        "b.ts"
    );
    assert_eq!(normalize_file("/home/me/notes.md", &roots), "notes.md");
    assert_eq!(normalize_file("/srv/x.ts", &roots), "/srv/x.ts");
    assert_eq!(normalize_file("/srv/x.ts", &[]), "/srv/x.ts");
}

// Ported from links.test.ts "ignores separators, a trailing slash and the case of drive paths only"
#[test]
fn same_path_and_under_root() {
    assert!(same_path("C:\\Users\\me\\", "c:/users/ME"));
    assert!(!same_path("/home/Me", "/home/me"));
    assert!(is_under_root(
        "/home/me/repo/.claude/worktrees/x",
        "/home/me/repo/"
    ));
    assert!(is_under_root("/home/me/repo", "/home/me/repo"));
    assert!(!is_under_root("/home/me/repository", "/home/me/repo"));
}

// Ported from links.test.ts "accepts drive, POSIX and UNC paths" / "rejects drive paths without a separator, ..."
#[test]
fn absolute_paths() {
    for p in ["C:\\Users\\me", "c:/x", "/home/me", "\\\\host\\share"] {
        assert!(is_absolute_path(p), "{p}");
    }
    for p in ["C:UsersmePycharmProjects", "C:", "repo", "./repo", ""] {
        assert!(!is_absolute_path(p), "{p}");
    }
}

#[test]
fn merge_files_dedupes_in_order() {
    let m = merge_files(
        &r(&["a.ts"]),
        &r(&["./b.ts", "a.ts", "", "/r/c.ts", "b.ts"]),
        &r(&["/r"]),
    );
    assert_eq!(m.next, r(&["a.ts", "b.ts", "c.ts"]));
    assert_eq!(m.added, r(&["b.ts", "c.ts"]));
}

#[test]
fn merge_commits_prefix_rule() {
    let m = merge_commits(&r(&["abc1234"]), &r(&["ABC1", "abc1234ff", "ddd"]));
    assert_eq!(m.next, r(&["abc1234ff", "ddd"]));
    assert_eq!(m.added, r(&["abc1234ff", "ddd"]));
    // a shorter one added in the same call and then extended is reported once
    let m = merge_commits(&[], &r(&["abcd", "abcdef"]));
    assert_eq!(m.next, r(&["abcdef"]));
    assert_eq!(m.added, r(&["abcdef"]));
}

#[test]
fn merge_prs_normalises() {
    let m = merge_prs(
        &[],
        &r(&[
            " https://github.com/o/r/pull/1/?x=1#y ",
            "https://github.com/o/r/pull/1",
        ]),
    );
    assert_eq!(m.next, r(&["https://github.com/o/r/pull/1"]));
}

#[test]
fn diff_and_normalize_links() {
    let prev = Links {
        files: r(&["a", "b"]),
        commits: r(&["1"]),
    };
    let next = Links {
        files: r(&["b", "c"]),
        commits: r(&["1"]),
    };
    let (added, removed) = diff_links(&prev, &next);
    assert_eq!((added.files, added.commits), (r(&["c"]), vec![]));
    assert_eq!((removed.files, removed.commits), (r(&["a"]), vec![]));
    assert!(is_empty_links(&Links {
        files: vec![],
        commits: vec![]
    }));
    let (f, c) = normalize_links(Some(&r(&["./a", "a"])), None, &[]);
    assert_eq!((f, c), (Some(r(&["a"])), None));
}

#[test]
fn repo_url_and_roots() {
    assert_eq!(
        normalize_repo_url(" https://x.com/o/r.GIT/ "),
        "https://x.com/o/r"
    );
    assert_eq!(
        project_roots(Some(" /a "), &r(&["/b", "/a", " "])),
        r(&["/a", "/b"])
    );
}
