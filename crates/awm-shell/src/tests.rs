use std::time::Instant;

use super::*;

fn target(arg: &str, repo: &str, auto: bool) -> MergeTarget {
    MergeTarget {
        arg: arg.to_owned(),
        repo: repo.to_owned(),
        auto,
    }
}

#[test]
fn gate_of_a_command() {
    for (command, expected) in [
        // Data, not commands.
        (
            "git commit -m \"$(cat <<'EOF'\nfix: don't run gh pr merge (yet)\nEOF\n)\"",
            "",
        ),
        (
            "git commit -m \"$(cat <<EOF\nfix: a \"git push\" (x\nEOF)\"",
            "",
        ),
        (
            "git commit -m \"$(cat <<-'EOF'\n\tgit push\n\tEOF\n)\" && git push",
            "push",
        ),
        ("git commit -F - <<\"E F\"\ngit push\nE F", ""),
        ("cat <<'EOF'\n$(git push)\nEOF", ""),
        ("cat <<A <<B\ngit push\nA\ngit push\nB\necho", ""),
        ("echo a # git push; it's", ""),
        ("git commit -m $'it\\'s git push'", ""),
        ("echo \\\n git status", ""),
        ("echo 'x' \"\\$(git push)\" '$(git push)'", ""),
        ("git push-x; git\npush", ""),
        ("git commit -m @\"\n\"git push\"\n\"@", ""),
        ("echo ${X:-git push}", ""),
        // The end of a construct is found by parsing it.
        ("echo \"$(echo ')' \")\" # )\n)\" && git push", "push"),
        ("echo \"$(case x in a) git push;; esac)\"", "push"),
        ("echo \"${X:-$(git push)}\"", "push"),
        ("echo \"${X:-\"}\"}\" && git push", "push"),
        ("echo $((1 << 2))\ngit push\n2", "push"),
        ("((x = 1 << y))\ngit push\ny", "push"),
        ("diff <(git push) x", "push"),
        ("cat <<EOF\n`git push`\nEOF", "push"),
        ("echo `echo \\`git push\\``", "push"),
        ("cat <<EOF && git push\nx\nEOF", "push"),
        ("cat <<EOF\nx\nEOF\ngit push", "push"),
        // Unterminated: read as commands.
        ("echo \"unterminated git push", "push"),
        ("echo \"$(echo 'x; git push", "push"),
        ("cat <<EOF\ngit push", "push"),
        ("echo $(git push", "push"),
        ("echo `git push", "push"),
        ("echo ${X git push", "push"),
        // Shells.
        ("bash -ec 'git push'", "push"),
        ("bash -c -e 'git push'", "push"),
        ("bash -eo pipefail -c 'git push'", "push"),
        ("sudo bash --rcfile x -c 'git push'", "push"),
        ("bash -c \"git -C $DIR push\"", "push"),
        ("bash -c \"git -C '$(pwd)' push\"", "push"),
        ("bash -c 'exec \"$@\"' _ git push", "push"),
        ("bash script.sh -c 'git push'", ""),
        ("bash script.sh <<EOF\ngit push\nEOF", ""),
        ("bash -s x <<'EOF'\ngit push\nEOF", "push"),
        ("bash <<< 'git push'", "push"),
        ("eval git push", "push"),
        ("powershell.exe -NoProfile -c git push", "push"),
        ("pwsh -File x.ps1 -c 'git push'", ""),
        // Words.
        ("git 2>&1 push", "push"),
        ("git push&>x", "push"),
        ("git -C {} push", "push"),
        ("git -C `pwd` push", "push"),
        ("if ($x) {git push}", "push"),
        ("if ($x) {1} else{git push}", "push"),
        ("C:\\bin\\git.exe push", "push"),
        ("$HOME/bin/git push", "push"),
        ("g\\it pu\\sh", "push"),
        ("git 'pu'\"sh\"", "push"),
        ("git push$X", "push"),
        ("git -C push", ""),
        ("gh pr --squash merge 5", "pr-merge"),
        ("gh pr create && gh pr merge 5", "pr-merge"),
    ] {
        assert_eq!(gate_command(command), expected, "{command}");
    }
}

#[test]
fn commits() {
    assert!(is_git_commit("git add -A && git -c a=b commit -m x"));
    assert!(is_git_commit("bash -lc 'git commit -m x'"));
    assert!(!is_git_commit("echo \"git commit\""));
    assert!(!is_git_commit("git commit-tree abc"));
}

#[test]
fn merge_targets() {
    for (command, expected) in [
        (
            "gh pr merge 5 --auto; (gh pr merge 6) && gh pr merge -R a/b 7",
            vec![
                target("5", "", true),
                target("6", "", false),
                target("7", "a/b", false),
            ],
        ),
        (
            "gh pr merge -dt title 5 -R=a/b",
            vec![target("5", "a/b", false)],
        ),
        (
            "gh pr merge -dRa/b -b\"text\" 5",
            vec![target("5", "a/b", false)],
        ),
        (
            "gh --repo \"$R\" pr merge \"$(cat pr)\"",
            vec![target("", "", false)],
        ),
        ("gh pr merge `cat pr` 5", vec![target("", "", false)]),
        (
            "gh pr merge 5 \\\n  --repo 'a/b'",
            vec![target("5", "a/b", false)],
        ),
        (
            "gh pr merge \"12\" 2>/dev/null",
            vec![target("12", "", false)],
        ),
        ("{gh pr merge 5}", vec![target("5", "", false)]),
        // Found once, although the words are also a script.
        ("eval gh pr merge 5", vec![target("5", "", false)]),
        ("pwsh -Command gh pr merge 5", vec![target("5", "", false)]),
        (
            "bash <<EOF\ngh pr merge $(gh pr merge 5)\nEOF",
            vec![target("", "", false), target("5", "", false)],
        ),
        ("gh pr view 5", vec![]),
    ] {
        assert_eq!(gh_pr_merge_targets(command), expected, "{command}");
    }
}

/// Hooks read whatever an agent types: no stack overflow, no pass per quote.
#[test]
fn hostile_input_ends_soon() {
    let started = Instant::now();
    let n = 20_000;
    for (piece, tail) in [
        ("$(", "git push"),
        ("\"$(", "; git push"),
        ("${X:-", " git push"),
        ("\"${X:-", "; git push"),
        ("(", "git push"),
        ("<(", "git push"),
        ("`", "git push"),
        ("\"`", "; git push"),
        ("\"$(\"$(')", "; git push"),
        ("<<E\n", "git push"),
        ("<<E\n E\n", "git push"),
        ("git -C ", "; git push"),
        ("eval ", "git push"),
        ("bash <<E\n$(", "git push"),
        ("then case ", "; git push"),
        ("bash -c ", "; git push"),
        ("pwsh ", "; git push"),
    ] {
        let command = piece.repeat(n) + tail;
        assert_eq!(gate_command(&command), "push", "{piece}");
    }
    assert!(started.elapsed().as_secs() < 30, "{:?}", started.elapsed());
}

#[test]
fn nested_shells_are_followed_to_the_limit() {
    let mut command = "git push".to_owned();
    for _ in 0..8 {
        command = format!("bash -c '{}'", command.replace('\'', "'\\''"));
    }
    assert_eq!(gate_command(&command), "push");
}
