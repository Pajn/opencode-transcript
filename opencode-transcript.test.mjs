import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import {
	buildDefaultOutputPath,
	listSessions,
	renderTranscript,
} from './opencode-session-transcript.ts'

function writeJson(path, value) {
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

function createStorageFixture() {
	const root = mkdtempSync(join(tmpdir(), 'opencode-transcript-'))
	const storageRoot = join(root, 'storage')
	const projectId = 'proj_current'

	writeJson(join(storageRoot, 'project', `${projectId}.json`), {
		id: projectId,
		worktree: '/tmp/current-project',
		time: { created: 1, updated: 1 },
	})

	return { root, storageRoot, projectId }
}

function createDbFixture() {
	const root = mkdtempSync(join(tmpdir(), 'opencode-transcript-db-'))
	const dbPath = join(root, 'opencode.db')
	const result = spawnSync(
		'python3',
		[
			'-c',
			`
import json
import sqlite3
import sys

db_path = sys.argv[1]
conn = sqlite3.connect(db_path)
cur = conn.cursor()
cur.executescript("""
CREATE TABLE project (
  id TEXT PRIMARY KEY,
  worktree TEXT NOT NULL,
  vcs TEXT,
  name TEXT,
  sandboxes TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL
);
CREATE TABLE session (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  parent_id TEXT,
  slug TEXT NOT NULL,
  directory TEXT NOT NULL,
  title TEXT NOT NULL,
  version TEXT NOT NULL,
  share_url TEXT,
  summary_additions INTEGER,
  summary_deletions INTEGER,
  summary_files INTEGER,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  time_compacting INTEGER,
  time_archived INTEGER
);
CREATE TABLE message (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE part (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  data TEXT NOT NULL
);
""")

cur.execute(
    "INSERT INTO project VALUES (?, ?, ?, ?, ?, ?, ?)",
    (
        "proj_current",
        "/tmp/current-project",
        "git",
        "current-project",
        "[]",
        1000,
        6000,
    ),
)

sessions = [
    (
        "ses_current_db",
        "proj_current",
        None,
        "current-db-session",
        "/tmp/current-project",
        "Current DB session",
        "1.2.20",
        None,
        None,
        None,
        None,
        5000,
        6000,
        None,
        None,
    ),
    (
        "ses_older_db",
        "proj_current",
        None,
        "older-db-session",
        "/tmp/current-project",
        "Older DB session",
        "1.2.20",
        None,
        None,
        None,
        None,
        1000,
        2000,
        None,
        None,
    ),
]
cur.executemany(
    "INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    sessions,
)

messages = [
    (
        "msg_current_user",
        "ses_current_db",
        json.dumps({"role": "user", "time": {"created": 5100}}),
    ),
    (
        "msg_current_assistant",
        "ses_current_db",
        json.dumps({"role": "assistant", "time": {"created": 5200, "completed": 5300}}),
    ),
    (
        "msg_older_user",
        "ses_older_db",
        json.dumps({"role": "user", "time": {"created": 1100}}),
    ),
]
cur.executemany("INSERT INTO message VALUES (?, ?, ?)", messages)

parts = [
    (
        "prt_current_user",
        "msg_current_user",
        "ses_current_db",
        json.dumps({"type": "text", "text": "Current database-backed prompt"}),
    ),
    (
        "prt_current_assistant",
        "msg_current_assistant",
        "ses_current_db",
        json.dumps({"type": "text", "text": "Current database-backed answer"}),
    ),
    (
        "prt_older_user",
        "msg_older_user",
        "ses_older_db",
        json.dumps({"type": "text", "text": "Older database-backed prompt"}),
    ),
]
cur.executemany("INSERT INTO part VALUES (?, ?, ?, ?)", parts)

conn.commit()
conn.close()
      `,
			dbPath,
		],
		{ encoding: 'utf8' },
	)

	assert.equal(result.status, 0, result.stderr)

	return { root, dbPath }
}

test('listSessions sorts newest to oldest by last message time', () => {
	const { storageRoot, projectId } = createStorageFixture()

	writeJson(join(storageRoot, 'session', projectId, 'ses_old.json'), {
		id: 'ses_old',
		projectID: projectId,
		directory: '/tmp/current-project',
		title: 'Older session',
		time: { created: 1000, updated: 2000 },
	})
	writeJson(join(storageRoot, 'session', projectId, 'ses_new.json'), {
		id: 'ses_new',
		projectID: projectId,
		directory: '/tmp/current-project',
		title: 'Newer session',
		time: { created: 1000, updated: 1500 },
	})

	writeJson(join(storageRoot, 'message', 'ses_old', 'msg_old.json'), {
		id: 'msg_old',
		sessionID: 'ses_old',
		role: 'assistant',
		time: { created: 2100, completed: 2200 },
	})
	writeJson(join(storageRoot, 'message', 'ses_new', 'msg_new.json'), {
		id: 'msg_new',
		sessionID: 'ses_new',
		role: 'assistant',
		time: { created: 3000, completed: 3100 },
	})

	const sessions = listSessions(storageRoot)

	assert.deepEqual(
		sessions.map((session) => session.id),
		['ses_new', 'ses_old'],
	)
	assert.equal(sessions[0].title, 'Newer session')
	assert.equal(sessions[0].lastMessageAt, 3100)
})

test('renderTranscript collapses synthetic file dumps and tool outputs into details blocks', () => {
	const { storageRoot, projectId } = createStorageFixture()

	writeJson(join(storageRoot, 'session', projectId, 'ses_demo.json'), {
		id: 'ses_demo',
		projectID: projectId,
		directory: '/tmp/current-project',
		title: 'Transcript demo',
		time: { created: 1000, updated: 2000 },
	})

	writeJson(join(storageRoot, 'message', 'ses_demo', 'msg_user.json'), {
		id: 'msg_user',
		sessionID: 'ses_demo',
		role: 'user',
		time: { created: 1100 },
	})
	writeJson(join(storageRoot, 'message', 'ses_demo', 'msg_assistant.json'), {
		id: 'msg_assistant',
		sessionID: 'ses_demo',
		role: 'assistant',
		modelID: 'gemini-3-flash-preview',
		time: { created: 1200, completed: 1300 },
	})

	writeJson(join(storageRoot, 'part', 'msg_user', 'prt_user_text.json'), {
		id: 'prt_user_text',
		sessionID: 'ses_demo',
		messageID: 'msg_user',
		type: 'text',
		text: 'Please inspect @notes.txt and summarize it.',
	})
	writeJson(join(storageRoot, 'part', 'msg_user', 'prt_user_synth_call.json'), {
		id: 'prt_user_synth_call',
		sessionID: 'ses_demo',
		messageID: 'msg_user',
		type: 'text',
		text: 'Called the Read tool with the following input: {"filePath":"/tmp/current-project/notes.txt"}',
		synthetic: true,
	})
	writeJson(join(storageRoot, 'part', 'msg_user', 'prt_user_synth_dump.json'), {
		id: 'prt_user_synth_dump',
		sessionID: 'ses_demo',
		messageID: 'msg_user',
		type: 'text',
		text: '<path>/tmp/current-project/notes.txt</path>\n<type>file</type>\n<content>1: hello\n2: world</content>',
		synthetic: true,
	})

	writeJson(join(storageRoot, 'part', 'msg_assistant', 'prt_reasoning.json'), {
		id: 'prt_reasoning',
		sessionID: 'ses_demo',
		messageID: 'msg_assistant',
		type: 'reasoning',
		text: 'Internal reasoning should not be exported.',
	})
	writeJson(
		join(storageRoot, 'part', 'msg_assistant', 'prt_assistant_text.json'),
		{
			id: 'prt_assistant_text',
			sessionID: 'ses_demo',
			messageID: 'msg_assistant',
			type: 'text',
			text: 'I found two lines in the file.',
			time: { start: 1200, end: 1200 },
		},
	)
	writeJson(join(storageRoot, 'part', 'msg_assistant', 'prt_tool.json'), {
		id: 'prt_tool',
		sessionID: 'ses_demo',
		messageID: 'msg_assistant',
		type: 'tool',
		tool: 'edit',
		state: {
			status: 'completed',
			input: {
				filePath: '/tmp/current-project/notes.txt',
				oldString: 'hello',
				newString: 'hello there',
			},
			output: 'Edit applied successfully.',
			title: 'notes.txt',
			metadata: {
				diff: '@@ -1 +1 @@\n-hello\n+hello there',
			},
		},
	})
	writeJson(join(storageRoot, 'part', 'msg_assistant', 'prt_compaction.json'), {
		id: 'prt_compaction',
		sessionID: 'ses_demo',
		messageID: 'msg_assistant',
		type: 'compaction',
		auto: true,
	})

	const markdown = renderTranscript(storageRoot, 'ses_demo')

	assert.match(markdown, /^# Transcript demo/m)
	assert.match(markdown, /## User/m)
	assert.match(markdown, /## gemini-3-flash-preview/m)
	assert.doesNotMatch(markdown, /## Assistant/m)
	assert.match(markdown, /Please inspect @notes\.txt and summarize it\./)
	assert.match(
		markdown,
		/<summary>Synthetic file content · notes\.txt<\/summary>/,
	)
	assert.match(markdown, /<summary>Thinking\.\.\.<\/summary>/)
	assert.match(markdown, /Internal reasoning should not be exported\./)
	assert.match(markdown, /<summary>Tool output · edit · notes\.txt<\/summary>/)
	assert.match(
		markdown,
		/<summary>Tool output · edit · notes\.txt<\/summary>[\s\S]*\*\*Input\*\*/,
	)
	assert.match(markdown, /```diff\n@@ -1 \+1 @@/)
	assert.doesNotMatch(markdown, /### Tool · `edit`/)
	assert.doesNotMatch(markdown, /type": "compaction"/)
})

test('renderTranscript groups consecutive assistant messages under one heading until the next user message', () => {
	const { storageRoot, projectId } = createStorageFixture()

	writeJson(join(storageRoot, 'session', projectId, 'ses_grouped.json'), {
		id: 'ses_grouped',
		projectID: projectId,
		directory: '/tmp/current-project',
		title: 'Grouped assistant turns',
		time: { created: 1000, updated: 3000 },
	})

	writeJson(join(storageRoot, 'message', 'ses_grouped', 'msg_user_one.json'), {
		id: 'msg_user_one',
		sessionID: 'ses_grouped',
		role: 'user',
		time: { created: 1100 },
	})
	writeJson(
		join(storageRoot, 'message', 'ses_grouped', 'msg_assistant_reasoning.json'),
		{
			id: 'msg_assistant_reasoning',
			sessionID: 'ses_grouped',
			role: 'assistant',
			modelID: 'gemini-3-flash-preview',
			time: { created: 1200, completed: 1250 },
		},
	)
	writeJson(
		join(storageRoot, 'message', 'ses_grouped', 'msg_assistant_tool.json'),
		{
			id: 'msg_assistant_tool',
			sessionID: 'ses_grouped',
			role: 'assistant',
			modelID: 'gemini-3-flash-preview',
			time: { created: 1300, completed: 1350 },
		},
	)
	writeJson(
		join(storageRoot, 'message', 'ses_grouped', 'msg_assistant_reply.json'),
		{
			id: 'msg_assistant_reply',
			sessionID: 'ses_grouped',
			role: 'assistant',
			modelID: 'gemini-3-flash-preview',
			time: { created: 1400, completed: 1450 },
		},
	)
	writeJson(join(storageRoot, 'message', 'ses_grouped', 'msg_user_two.json'), {
		id: 'msg_user_two',
		sessionID: 'ses_grouped',
		role: 'user',
		time: { created: 2000 },
	})
	writeJson(
		join(storageRoot, 'message', 'ses_grouped', 'msg_assistant_two.json'),
		{
			id: 'msg_assistant_two',
			sessionID: 'ses_grouped',
			role: 'assistant',
			modelID: 'gemini-3-flash-preview',
			time: { created: 2100, completed: 2200 },
		},
	)

	writeJson(join(storageRoot, 'part', 'msg_user_one', 'prt_user_one.json'), {
		id: 'prt_user_one',
		sessionID: 'ses_grouped',
		messageID: 'msg_user_one',
		type: 'text',
		text: 'Please investigate the navigation updates.',
	})
	writeJson(
		join(
			storageRoot,
			'part',
			'msg_assistant_reasoning',
			'prt_assistant_reasoning.json',
		),
		{
			id: 'prt_assistant_reasoning',
			sessionID: 'ses_grouped',
			messageID: 'msg_assistant_reasoning',
			type: 'reasoning',
			text: '# Analyzing Navigation Updates\n\nLooking through the navigation flow.',
		},
	)
	writeJson(
		join(storageRoot, 'part', 'msg_assistant_tool', 'prt_assistant_tool.json'),
		{
			id: 'prt_assistant_tool',
			sessionID: 'ses_grouped',
			messageID: 'msg_assistant_tool',
			type: 'tool',
			tool: 'read',
			state: {
				status: 'completed',
				title: 'navigation.ts',
				input: {
					filePath: '/tmp/current-project/navigation.ts',
				},
				output: 'Navigation file contents',
			},
		},
	)
	writeJson(
		join(
			storageRoot,
			'part',
			'msg_assistant_reply',
			'prt_assistant_reply.json',
		),
		{
			id: 'prt_assistant_reply',
			sessionID: 'ses_grouped',
			messageID: 'msg_assistant_reply',
			type: 'text',
			text: 'I found one navigation issue to fix.',
		},
	)
	writeJson(join(storageRoot, 'part', 'msg_user_two', 'prt_user_two.json'), {
		id: 'prt_user_two',
		sessionID: 'ses_grouped',
		messageID: 'msg_user_two',
		type: 'text',
		text: 'Thanks. What about the provider wiring?',
	})
	writeJson(
		join(storageRoot, 'part', 'msg_assistant_two', 'prt_assistant_two.json'),
		{
			id: 'prt_assistant_two',
			sessionID: 'ses_grouped',
			messageID: 'msg_assistant_two',
			type: 'text',
			text: 'The provider wiring looks correct.',
		},
	)

	const markdown = renderTranscript(storageRoot, 'ses_grouped')

	assert.equal(markdown.match(/^## User · /gm)?.length ?? 0, 2)
	assert.equal(
		markdown.match(/^## gemini-3-flash-preview · /gm)?.length ?? 2,
		2,
	)
	assert.match(markdown, /<summary>Analyzing Navigation Updates<\/summary>/)
	assert.match(
		markdown,
		/<summary>Tool output · read · navigation\.ts<\/summary>/,
	)
	assert.match(markdown, /I found one navigation issue to fix\./)
	assert.match(markdown, /The provider wiring looks correct\./)
})

test('buildDefaultOutputPath slugifies the title and keeps the session id', () => {
	const outputPath = buildDefaultOutputPath('/tmp/output', {
		id: 'ses_demo',
		title: 'Fixing notarytool credential storage error',
	})

	assert.equal(
		outputPath,
		'/tmp/output/opencode-fixing-notarytool-credential-storage-error-ses_demo.md',
	)
})

test('CLI interactive flow can select a session and save a markdown transcript', () => {
	const { root, storageRoot, projectId } = createStorageFixture()
	const outputPath = join(root, 'interactive-transcript.md')

	writeJson(join(storageRoot, 'session', projectId, 'ses_interactive.json'), {
		id: 'ses_interactive',
		projectID: projectId,
		directory: '/tmp/current-project',
		title: 'Interactive demo',
		time: { created: 1000, updated: 2000 },
	})
	writeJson(
		join(
			storageRoot,
			'message',
			'ses_interactive',
			'msg_user_interactive.json',
		),
		{
			id: 'msg_user_interactive',
			sessionID: 'ses_interactive',
			role: 'user',
			time: { created: 1100 },
		},
	)
	writeJson(
		join(
			storageRoot,
			'part',
			'msg_user_interactive',
			'prt_user_interactive.json',
		),
		{
			id: 'prt_user_interactive',
			sessionID: 'ses_interactive',
			messageID: 'msg_user_interactive',
			type: 'text',
			text: 'Hello from the interactive test.',
		},
	)

	const result = spawnSync(
		process.execPath,
		[
			'opencode-session-transcript.ts',
			'--storage-root',
			storageRoot,
			'--output',
			outputPath,
		],
		{
			input: '1\n1\n',
			encoding: 'utf8',
		},
	)

	assert.equal(result.status, 0, result.stderr || result.stdout)
	assert.equal(existsSync(outputPath), true)
	assert.match(readFileSync(outputPath, 'utf8'), /^# Interactive demo/m)
})

test('CLI can load the newest session from the SQLite opencode database', () => {
	const { root, dbPath } = createDbFixture()
	const outputPath = join(root, 'db-backed-transcript.md')

	const result = spawnSync(
		'bun',
		[
			'opencode-session-transcript.ts',
			'--database-path',
			dbPath,
			'--output',
			outputPath,
		],
		{
			input: '1\n1\n',
			encoding: 'utf8',
		},
	)

	assert.equal(result.status, 0, result.stderr || result.stdout)
	assert.equal(existsSync(outputPath), true)
	assert.match(readFileSync(outputPath, 'utf8'), /^# Current DB session/m)
})

test('CLI gist upload prints the URL and emits an OSC 52 copy sequence when forced', () => {
	const { root, dbPath } = createDbFixture()
	const binRoot = join(root, 'bin')
	mkdirSync(binRoot, { recursive: true })

	const ghPath = join(binRoot, 'gh')
	writeFileSync(
		ghPath,
		'#!/bin/sh\nprintf "%s\\n" "https://gist.github.com/example/transcript"\n',
	)
	chmodSync(ghPath, 0o755)

	const result = spawnSync(
		'bun',
		[
			'opencode-session-transcript.ts',
			'--database-path',
			dbPath,
			'--session',
			'ses_current_db',
			'--action',
			'gist',
		],
		{
			encoding: 'utf8',
			env: {
				...process.env,
				PATH: `${binRoot}:${process.env.PATH}`,
				OPENCODE_TRANSCRIPT_FORCE_OSC52: '1',
			},
		},
	)

	assert.equal(result.status, 0, result.stderr || result.stdout)
	assert.equal(result.stdout, 'https://gist.github.com/example/transcript\n')
	// biome-ignore lint/suspicious/noControlCharactersInRegex: escape codes for terminal copy/paste
	assert.match(result.stderr, /\u001B]52;c;.+\u0007/)
})
