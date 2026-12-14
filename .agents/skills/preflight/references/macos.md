# Preflight on macOS

macOS asks the user before an app reaches the local network or reads guarded folders and drives.
It grants that access per app: the app at the top of the process tree, which macOS calls the
responsible app. A terminal, a desktop agent app and a scheduler each hold their own grants, so
the same command can pass in one and fail in another.

## Which checks may raise a prompt?

The probe marks these `[present]` and runs them first:

- **SSH and URLs to hosts on the local network**: names ending in `.local`, private addresses,
  and any entry with `"lan": true`. This is the Local Network permission.
- **Mounted drives under `/Volumes/`**: the Network Volumes or Removable Volumes permission.
- **Desktop, Documents, Downloads and iCloud Drive**: the Files and Folders permissions.

The first attempt raises the prompt and usually fails at once. Answer the prompt, then run the
probe again.

## What does each failure look like, and what fixes it?

| What the probe prints | Cause | Fix |
|---|---|---|
| `ssh <host>: ... No route to host` while Terminal reaches the host | The app has no Local Network access | System Settings > Privacy & Security > Local Network: turn the app on, then restart it. Or start the task from Terminal. |
| `read /Volumes/<drive>: Operation not permitted (stat works, reading does not)` | The app has no access to network or removable volumes | System Settings > Privacy & Security > Files and Folders > the app > Network Volumes or Removable Volumes. Or give the app Full Disk Access. Restart the app. |
| `url <host>: ... Could not connect` or a proxy error, only inside a headless run | The run's sandbox blocks the host | Allow the host in the sandbox's network rules, or install what the task downloads from Terminal before the run. |
| `sleep: system sleeps after N min idle` | The Mac may sleep mid-run | Start the run under `caffeinate -i`, or set the Mac not to sleep while on power in System Settings > Battery > Options. |

Nothing can grant these permissions from a script: the user must click Allow or turn a switch on.
So the attended run comes first, while the user is at the machine.

## How do I run the probe in the same context as an unattended run?

- **Job runner script**: call the probe from the runner itself, right before it starts the
  task, with the same environment. A runner that clears the environment, such as with `env -i`,
  drops variables the task needs, and the probe then shows them as unset.
- **Headless agent run**: start one short headless run with the same app, account, sandbox and
  allowed tools as the task, whose only job is to run the probe. Its output is what the task
  will see.
- **Scheduler (launchd or cron)**: such a job has no responsible app, so prompts cannot appear
  and guarded access fails. Run the probe once from the same scheduler entry while the user is
  present, and grant access to the program the entry starts.

## Useful commands

All of these only read. None changes a setting.

```bash
pmset -g
```

```bash
pmset -g assertions
```

```bash
df -h /Volumes/<drive>
```

`df` shows what backs a drive: a path starting with `//` is an SMB share from another machine.
