use super::*;

async fn command(shell: &Shell, text: &str) -> String {
	let (tx, rx) = flume::unbounded();
	let result = shell
		.run(
			ShellRunOptions { command: text.to_owned(), ..ShellRunOptions::default() },
			Some(tx),
			CancelToken::default(),
		)
		.await
		.unwrap();
	assert_eq!(result.exit_code, Some(0));
	rx.try_iter().collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn checkpoint_preserves_state_and_fork_adoption() {
	let root = Shell::new(None);
	command(&root, "value=base; f() { echo \"$value\"; }").await;
	let fork = root.fork();
	command(&fork, "value=changed").await;
	let saved_root = root.export_state().await.unwrap();
	let saved_fork = fork.export_state().await.unwrap();
	drop(root);
	drop(fork);
	let root = Shell::restore_state(&saved_root, None).await.unwrap();
	let fork = Shell::restore_state(&saved_fork, None).await.unwrap();
	assert!(root.adopt(&fork));
	assert_eq!(command(&root, "f").await.trim(), "changed");
}

#[tokio::test(flavor = "multi_thread")]
async fn checkpoint_refuses_open_descriptors_without_breaking_original() {
	let dir = tempfile::tempdir().unwrap();
	let shell = Shell::new(None);
	let file = dir.path().join("retained");
	command(&shell, &format!("exec 9>'{}'", file.display())).await;
	assert!(shell.export_state().await.is_err());
	command(&shell, "echo retained >&9; exec 9>&-").await;
	assert_eq!(std::fs::read_to_string(file).unwrap().trim(), "retained");
}

#[tokio::test(flavor = "multi_thread")]
async fn checkpoint_refuses_live_background_work() {
	let shell = Shell::new(None);
	command(&shell, "sleep 60 &").await;
	assert!(shell.export_state().await.is_err());
	command(&shell, "kill $!; wait $! || :").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn checkpoint_preserves_cwd_and_url_mounts() {
	let dir = tempfile::tempdir().unwrap();
	let shell = Shell::new(None);
	command(
		&shell,
		&format!(
			"cd '{}'; urlmap local:// '{}'; echo persisted > local://state",
			dir.path().display(),
			dir.path().display()
		),
	)
	.await;
	let bytes = shell.export_state().await.unwrap();
	drop(shell);
	let restored = Shell::restore_state(&bytes, None).await.unwrap();
	assert_eq!(
		command(&restored, "pwd; cat local://state").await,
		format!("{}\npersisted\n", dir.path().display())
	);
}

#[tokio::test(flavor = "multi_thread")]
async fn checkpoint_rejects_an_active_run_without_waiting_for_it() {
	let shell = Arc::new(Shell::new(None));
	let owner = Arc::clone(&shell);
	let (tx, rx) = flume::unbounded();
	let run = tokio::spawn(async move {
		owner
			.run(
				ShellRunOptions { command: "echo started; sleep 60".to_owned(), ..ShellRunOptions::default() },
				Some(tx),
				CancelToken::new(Some(1000)),
			)
			.await
	});
	let output = tokio::time::timeout(Duration::from_secs(5), rx.recv_async()).await.unwrap().unwrap();
	assert!(output.contains("started"));
	assert!(
		shell
			.export_state()
			.await
			.unwrap_err()
			.to_string()
			.contains("running")
	);
	shell.abort().await;
	let _ = run.await;
	drop(rx);
}

#[tokio::test(flavor = "multi_thread")]
async fn checkpoint_rejects_corruption_and_incompatible_version() {
	assert!(Shell::restore_state(b"invalid", None).await.is_err());
	let shell = Shell::new(None);
	let mut checkpoint: serde_json::Value =
		serde_json::from_slice(&shell.export_state().await.unwrap()).unwrap();
	checkpoint["version"] = serde_json::Value::String("incompatible".to_owned());
	assert!(
		Shell::restore_state(&serde_json::to_vec(&checkpoint).unwrap(), None)
			.await
			.is_err()
	);
}
