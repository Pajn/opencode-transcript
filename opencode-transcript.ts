#!/usr/bin/env bun

import { execFileSync } from 'node:child_process'
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline/promises'

interface TimestampRange {
	created?: number
	updated?: number
	completed?: number
	start?: number
	end?: number
}

interface SessionRecord {
	id: string
	projectID?: string
	directory?: string
	title?: string
	slug?: string
	time?: TimestampRange
}

interface ProjectRecord {
	id: string
	worktree?: string
	sandboxes?: string[]
}

interface MessageRecord {
	id: string
	sessionID: string
	modelID?: string
	role: string
	time?: TimestampRange
}

interface ToolState {
	status?: string
	input?: unknown
	output?: unknown
	title?: string
	metadata?: {
		diff?: string
		[key: string]: unknown
	}
	time?: TimestampRange
}

interface PartRecord {
	id: string
	sessionID: string
	messageID: string
	type: string
	text?: string
	tool?: string
	synthetic?: boolean
	state?: ToolState
	time?: TimestampRange
}

interface DatabaseProjectRow {
	id: string
	worktree: string
	sandboxes: string
}

interface DatabaseSessionRow {
	id: string
	project_id: string
	parent_id: string | null
	slug: string
	directory: string
	title: string
	version: string
	time_created: number
	time_updated: number
}

interface DatabaseTranscriptRow {
	message_id: string
	message_data: string
	part_id: string | null
	part_message_id: string | null
	part_session_id: string | null
	part_data: string | null
}

export interface SessionSummary {
	id: string
	title: string
	directory?: string
	projectID?: string
	createdAt: number
	updatedAt: number
	lastMessageAt: number
	messageCount: number
}

interface TranscriptSession {
	record: SessionRecord
	messages: MessageRecord[]
	partsByMessage: Map<string, PartRecord[]>
	summary: SessionSummary
}

interface TranscriptSection {
	headingMessage: MessageRecord
	blocks: string[]
}

interface CliOptions {
	databasePath?: string
	legacyStorageExplicit: boolean
	storageRoot: string
	cwd: string
	sessionId?: string
	action?: 'save' | 'gist'
	outputPath?: string
	stdout: boolean
	allSessions: boolean
}

interface PromptOption<T> {
	label: string
	value: T
}

interface PromptSession {
	question(prompt: string): Promise<string>
	close(): void
}

interface BunReadonlyDatabase {
	query(sql: string): {
		all(...params: unknown[]): unknown[]
	}
	close(throwOnError?: boolean): void
}

const DEFAULT_STORAGE_ROOT = join(
	homedir(),
	'.local',
	'share',
	'opencode',
	'storage',
)
const DEFAULT_DATABASE_PATH = join(
	homedir(),
	'.local',
	'share',
	'opencode',
	'opencode.db',
)

export function buildDefaultOutputPath(
	cwd: string,
	session: Pick<SessionSummary, 'id' | 'title'>,
): string {
	const slug = slugify(session.title) || 'session'
	return join(cwd, `opencode-${slug}-${session.id}.md`)
}

export function listSessions(sourcePath: string): SessionSummary[] {
	if (detectSourceKind(sourcePath) === 'database') {
		return listSessionsFromDatabase(sourcePath)
	}

	return listSessionsFromLegacyStorage(sourcePath)
}

export function renderTranscript(
	sourcePath: string,
	sessionId: string,
): string {
	const session = loadTranscriptSession(sourcePath, sessionId)
	const lines: string[] = []

	lines.push(`# ${session.summary.title}`)
	lines.push('')
	lines.push(`- Session ID: \`${session.summary.id}\``)
	if (session.summary.directory) {
		lines.push(`- Directory: \`${session.summary.directory}\``)
	}
	lines.push(`- Created: ${formatAbsoluteTime(session.summary.createdAt)}`)
	lines.push(
		`- Last message: ${formatAbsoluteTime(session.summary.lastMessageAt)}`,
	)
	lines.push(`- Messages: ${session.summary.messageCount}`)
	lines.push('')

	for (const section of buildTranscriptSections(
		session.messages,
		session.partsByMessage,
	)) {
		lines.push(`## ${formatMessageHeading(section.headingMessage)}`)
		lines.push('')

		if (section.blocks.length === 0) {
			lines.push('_No transcriptable content._')
		} else {
			lines.push(section.blocks.join('\n\n'))
		}
		lines.push('')
	}

	return `${lines.join('\n').trimEnd()}\n`
}

function buildTranscriptSections(
	messages: MessageRecord[],
	partsByMessage: Map<string, PartRecord[]>,
): TranscriptSection[] {
	const sections: TranscriptSection[] = []

	for (const message of messages) {
		const blocks = renderMessageParts(partsByMessage.get(message.id) ?? [])
		const previousSection = sections.at(-1)

		if (
			message.role === 'assistant' &&
			previousSection?.headingMessage.role === 'assistant'
		) {
			previousSection.blocks.push(...blocks)
			if (!previousSection.headingMessage.modelID && message.modelID) {
				previousSection.headingMessage = {
					...previousSection.headingMessage,
					modelID: message.modelID,
				}
			}
			continue
		}

		sections.push({
			headingMessage: { ...message },
			blocks,
		})
	}

	return sections
}

function loadTranscriptSession(
	sourcePath: string,
	sessionId: string,
): TranscriptSession {
	if (detectSourceKind(sourcePath) === 'database') {
		return loadTranscriptSessionFromDatabase(sourcePath, sessionId)
	}

	return loadTranscriptSessionFromLegacyStorage(sourcePath, sessionId)
}

function compareSessions(left: SessionSummary, right: SessionSummary): number {
	return (
		right.lastMessageAt - left.lastMessageAt ||
		right.updatedAt - left.updatedAt ||
		right.createdAt - left.createdAt ||
		left.title.localeCompare(right.title)
	)
}

function createSessionSummary(
	record: SessionRecord,
	projects: Map<string, ProjectRecord>,
	messages: MessageRecord[],
): SessionSummary {
	const createdAt = record.time?.created ?? 0
	const updatedAt = record.time?.updated ?? createdAt
	const lastMessageAt =
		Math.max(
			updatedAt,
			...messages.map((message) => getMessageTimestamp(message)),
		) ||
		updatedAt ||
		createdAt

	return {
		id: record.id,
		title: record.title?.trim() || record.slug?.trim() || record.id,
		directory:
			record.directory ?? projects.get(record.projectID ?? '')?.worktree,
		projectID: record.projectID,
		createdAt,
		updatedAt,
		lastMessageAt,
		messageCount: messages.length,
	}
}

function listSessionsFromLegacyStorage(storageRoot: string): SessionSummary[] {
	const projects = loadProjectsFromLegacyStorage(storageRoot)
	const sessionRecords = listJsonFiles(join(storageRoot, 'session')).map(
		(path) => readJson<SessionRecord>(path),
	)

	const sessions = sessionRecords.map((record) =>
		createSessionSummary(
			record,
			projects,
			loadMessagesFromLegacyStorage(storageRoot, record.id),
		),
	)

	return sessions.sort(compareSessions)
}

function loadTranscriptSessionFromLegacyStorage(
	storageRoot: string,
	sessionId: string,
): TranscriptSession {
	const sessionRecord = findLegacySessionRecord(storageRoot, sessionId)
	const projects = loadProjectsFromLegacyStorage(storageRoot)
	const messages = loadMessagesFromLegacyStorage(storageRoot, sessionId)

	if (messages.length === 0) {
		throw new Error(`No messages found for session "${sessionId}".`)
	}

	const partsByMessage = new Map<string, PartRecord[]>()
	for (const message of messages) {
		partsByMessage.set(
			message.id,
			loadPartsFromLegacyStorage(storageRoot, message.id),
		)
	}

	return {
		record: sessionRecord,
		messages,
		partsByMessage,
		summary: createSessionSummary(sessionRecord, projects, messages),
	}
}

function findLegacySessionRecord(
	storageRoot: string,
	sessionId: string,
): SessionRecord {
	const path = listJsonFiles(join(storageRoot, 'session')).find(
		(candidate) => basename(candidate) === `${sessionId}.json`,
	)

	if (!path) {
		throw new Error(`Unable to find a session record for "${sessionId}".`)
	}

	return readJson<SessionRecord>(path)
}

function loadProjectsFromLegacyStorage(
	storageRoot: string,
): Map<string, ProjectRecord> {
	const result = new Map<string, ProjectRecord>()
	for (const path of listJsonFiles(join(storageRoot, 'project'))) {
		const record = readJson<ProjectRecord>(path)
		result.set(record.id, record)
	}
	return result
}

function loadMessagesFromLegacyStorage(
	storageRoot: string,
	sessionId: string,
): MessageRecord[] {
	const root = join(storageRoot, 'message', sessionId)
	if (!existsSync(root)) return []

	return listJsonFiles(root)
		.map((path) => readJson<MessageRecord>(path))
		.sort((left, right) => {
			return (
				getMessageTimestamp(left) - getMessageTimestamp(right) ||
				left.id.localeCompare(right.id)
			)
		})
}

function loadPartsFromLegacyStorage(
	storageRoot: string,
	messageId: string,
): PartRecord[] {
	const root = join(storageRoot, 'part', messageId)
	if (!existsSync(root)) return []

	return listJsonFiles(root)
		.map((path) => readJson<PartRecord>(path))
		.sort((left, right) => {
			return (
				getPartTimestamp(left) - getPartTimestamp(right) ||
				left.id.localeCompare(right.id)
			)
		})
}

function detectSourceKind(sourcePath: string): 'database' | 'legacy' {
	return sourcePath.endsWith('.db') ? 'database' : 'legacy'
}

function listSessionsFromDatabase(databasePath: string): SessionSummary[] {
	const projects = loadProjectsFromDatabase(databasePath)
	const rows = queryDatabase<DatabaseSessionRow>(
		databasePath,
		`SELECT id, project_id, parent_id, slug, directory, title, version,
            time_created, time_updated
     FROM session
     WHERE parent_id IS NULL
     ORDER BY time_updated DESC`,
	)

	return rows
		.map((row) => {
			const record = toSessionRecordFromDatabase(row)
			return {
				id: record.id,
				title: record.title?.trim() || record.slug?.trim() || record.id,
				directory:
					record.directory ?? projects.get(record.projectID ?? '')?.worktree,
				projectID: record.projectID,
				createdAt: record.time?.created ?? 0,
				updatedAt: record.time?.updated ?? 0,
				lastMessageAt: record.time?.updated ?? record.time?.created ?? 0,
				messageCount: 0,
			}
		})
		.sort(compareSessions)
}

function loadTranscriptSessionFromDatabase(
	databasePath: string,
	sessionId: string,
): TranscriptSession {
	const projects = loadProjectsFromDatabase(databasePath)
	const sessionRows = queryDatabase<DatabaseSessionRow>(
		databasePath,
		`SELECT id, project_id, parent_id, slug, directory, title, version,
            time_created, time_updated
     FROM session
     WHERE id = ?`,
		[sessionId],
	)

	const sessionRow = sessionRows[0]
	if (!sessionRow) {
		throw new Error(`Unable to find a session record for "${sessionId}".`)
	}

	const record = toSessionRecordFromDatabase(sessionRow)
	const transcriptRows = queryDatabase<DatabaseTranscriptRow>(
		databasePath,
		`SELECT m.id AS message_id, m.data AS message_data,
            p.id AS part_id, p.message_id AS part_message_id,
            p.session_id AS part_session_id, p.data AS part_data
     FROM message m
     LEFT JOIN part p ON p.message_id = m.id
     WHERE m.session_id = ?
     ORDER BY m.id ASC, p.id ASC`,
		[sessionId],
	)

	const messageMap = new Map<string, MessageRecord>()
	const partsByMessage = new Map<string, PartRecord[]>()

	for (const row of transcriptRows) {
		if (!messageMap.has(row.message_id)) {
			messageMap.set(
				row.message_id,
				toMessageRecordFromDatabase(sessionId, row),
			)
			partsByMessage.set(row.message_id, [])
		}

		const part = toPartRecordFromDatabase(row)
		if (part) {
			partsByMessage.get(row.message_id)?.push(part)
		}
	}

	const messages = [...messageMap.values()]
	if (messages.length === 0) {
		throw new Error(`No messages found for session "${sessionId}".`)
	}

	return {
		record,
		messages,
		partsByMessage,
		summary: createSessionSummary(record, projects, messages),
	}
}

function loadProjects(sourcePath: string): Map<string, ProjectRecord> {
	if (detectSourceKind(sourcePath) === 'database') {
		return loadProjectsFromDatabase(sourcePath)
	}

	return loadProjectsFromLegacyStorage(sourcePath)
}

function loadProjectsFromDatabase(
	databasePath: string,
): Map<string, ProjectRecord> {
	const rows = queryDatabase<DatabaseProjectRow>(
		databasePath,
		'SELECT id, worktree, sandboxes FROM project',
	)
	const projects = new Map<string, ProjectRecord>()

	for (const row of rows) {
		projects.set(row.id, {
			id: row.id,
			worktree: row.worktree,
			sandboxes: parseSandboxes(row.sandboxes),
		})
	}

	return projects
}

function toSessionRecordFromDatabase(row: DatabaseSessionRow): SessionRecord {
	return {
		id: row.id,
		projectID: row.project_id,
		directory: row.directory,
		title: row.title,
		slug: row.slug,
		time: {
			created: row.time_created,
			updated: row.time_updated,
		},
	}
}

function toMessageRecordFromDatabase(
	sessionId: string,
	row: DatabaseTranscriptRow,
): MessageRecord {
	const data = JSON.parse(row.message_data) as {
		role?: string
		time?: TimestampRange
	}

	return {
		id: row.message_id,
		sessionID: sessionId,
		modelID: (data as { modelID?: string }).modelID,
		role: data.role ?? 'assistant',
		time: data.time,
	}
}

function toPartRecordFromDatabase(
	row: DatabaseTranscriptRow,
): PartRecord | undefined {
	if (
		row.part_id === null ||
		row.part_message_id === null ||
		row.part_session_id === null ||
		row.part_data === null
	) {
		return undefined
	}

	const data = JSON.parse(row.part_data) as {
		type?: string
		text?: string
		tool?: string
		synthetic?: boolean
		state?: ToolState
		time?: TimestampRange
	}

	return {
		id: row.part_id,
		messageID: row.part_message_id,
		sessionID: row.part_session_id,
		type: data.type ?? 'unknown',
		text: data.text,
		tool: data.tool,
		synthetic: data.synthetic,
		state: data.state,
		time: data.time,
	}
}

function parseSandboxes(value: string): string[] {
	try {
		const sandboxes = JSON.parse(value)
		return Array.isArray(sandboxes)
			? sandboxes.filter(
					(sandbox): sandbox is string => typeof sandbox === 'string',
				)
			: []
	} catch {
		return []
	}
}

function queryDatabase<Row>(
	databasePath: string,
	query: string,
	params: unknown[] = [],
): Row[] {
	const database = openReadonlyDatabase(databasePath)

	try {
		return database.query(query).all(...params) as Row[]
	} finally {
		database.close(false)
	}
}

function openReadonlyDatabase(databasePath: string): BunReadonlyDatabase {
	if (!isBunRuntime()) {
		throw new Error(
			`SQLite-backed session access requires Bun. Re-run with: bun ${process.argv[1] ?? 'tools/scripts/opencode-session-transcript.ts'}`,
		)
	}

	const { Database } = require('bun:sqlite') as {
		Database: new (
			path: string,
			options?: { readonly?: boolean; create?: boolean },
		) => BunReadonlyDatabase
	}

	return new Database(databasePath, { readonly: true, create: false })
}

function isBunRuntime(): boolean {
	return typeof Bun !== 'undefined'
}

function renderMessageParts(parts: PartRecord[]): string[] {
	const blocks: string[] = []

	for (let index = 0; index < parts.length; index += 1) {
		const part = parts[index]

		if (part.type === 'text' && part.synthetic) {
			const paired = renderSyntheticPair(part, parts[index + 1])
			if (paired) {
				blocks.push(paired.markdown)
				if (paired.consumeNext) index += 1
				continue
			}

			const synthetic = renderSyntheticText(part.text ?? '')
			if (synthetic) {
				blocks.push(synthetic)
			}
			continue
		}

		if (part.type === 'text') {
			const text = stripInlineToolCallAnnotations(part.text ?? '').trim()
			if (text) {
				blocks.push(text)
			}
			continue
		}

		if (part.type === 'reasoning') {
			const reasoning = renderReasoningPart(part)
			if (reasoning) {
				blocks.push(reasoning)
			}
			continue
		}

		if (part.type === 'tool') {
			blocks.push(renderToolPart(part))
			continue
		}

		if (part.type === 'file') {
			continue
		}

		if (
			part.type === 'step-start' ||
			part.type === 'step-finish' ||
			part.type === 'patch' ||
			part.type === 'compaction'
		) {
		}
	}

	return blocks
}

function renderSyntheticPair(
	part: PartRecord,
	nextPart: PartRecord | undefined,
): { markdown: string; consumeNext: boolean } | undefined {
	const text = part.text ?? ''
	if (
		!text.startsWith('Called the ') ||
		!nextPart?.synthetic ||
		nextPart.type !== 'text'
	) {
		return undefined
	}

	const dump = parseSyntheticFileDump(nextPart.text ?? '')
	if (!dump) {
		return undefined
	}

	const toolName = extractSyntheticToolName(text) ?? 'Read'
	const input = extractSyntheticToolInput(text)
	const body: string[] = []

	body.push(`**Tool:** ${toolName}`)
	if (input) {
		body.push('')
		body.push('**Input**')
		body.push('')
		body.push(renderCodeFence(input, 'json'))
	}
	body.push('')
	body.push('**Content**')
	body.push('')
	body.push(renderCodeFence(dump.content, 'text'))

	return {
		markdown: renderDetailsBlock(
			`Synthetic file content · ${dump.filename}`,
			body.join('\n'),
		),
		consumeNext: true,
	}
}

function renderSyntheticText(text: string): string | undefined {
	const trimmed = text.trim()
	if (!trimmed || trimmed === 'Continue if you have next steps') {
		return undefined
	}

	const dump = parseSyntheticFileDump(trimmed)
	if (dump) {
		return renderDetailsBlock(
			`Synthetic file content · ${dump.filename}`,
			renderCodeFence(dump.content, 'text'),
		)
	}

	if (trimmed.startsWith('Called the ')) {
		const toolName = extractSyntheticToolName(trimmed) ?? 'tool'
		const input = extractSyntheticToolInput(trimmed)
		const body = input
			? renderCodeFence(input, 'json')
			: renderCodeFence(trimmed, 'text')
		return renderDetailsBlock(`Synthetic tool call · ${toolName}`, body)
	}

	return renderDetailsBlock(
		'Synthetic opencode content',
		renderCodeFence(trimmed, 'text'),
	)
}

function renderToolPart(part: PartRecord): string {
	const state = part.state ?? {}
	const detailSections: string[] = []

	if (state.input !== undefined) {
		detailSections.push('**Input**')
		detailSections.push('')
		detailSections.push(renderCodeFence(state.input, 'json'))
	}

	if (state.status) {
		if (detailSections.length > 0) {
			detailSections.push('')
		}
		detailSections.push(`**Status:** ${state.status}`)
	}
	if (state.output !== undefined && state.output !== '') {
		if (detailSections.length > 0) {
			detailSections.push('')
		}
		detailSections.push('**Output**')
		detailSections.push('')
		detailSections.push(
			renderCodeFence(state.output, inferFenceLanguage(state.output)),
		)
	}
	if (state.metadata?.diff) {
		if (detailSections.length > 0) {
			detailSections.push('')
		}
		detailSections.push('**Diff**')
		detailSections.push('')
		detailSections.push(renderCodeFence(state.metadata.diff, 'diff'))
	}
	if (detailSections.length === 0) {
		detailSections.push('_No output captured._')
	}

	return renderDetailsBlock(buildToolSummary(part), detailSections.join('\n'))
}

function renderReasoningPart(part: PartRecord): string | undefined {
	const text = part.text?.trim()
	if (!text) {
		return undefined
	}

	const { summary, body } = extractReasoningDetails(text)
	return renderDetailsBlock(summary, body)
}

function extractReasoningDetails(text: string): {
	summary: string
	body: string
} {
	const markdownHeadingMatch = text.match(
		/^\s*#+\s+(.+?)\s*(?:\n+|$)([\s\S]*)$/,
	)
	if (markdownHeadingMatch) {
		const body = markdownHeadingMatch[2].trim()
		return {
			summary: markdownHeadingMatch[1].trim(),
			body: body || text.trim(),
		}
	}

	const boldHeadingMatch = text.match(/^\s*\*\*(.+?)\*\*\s*(?:\n+|$)([\s\S]*)$/)
	if (boldHeadingMatch) {
		const body = boldHeadingMatch[2].trim()
		return {
			summary: boldHeadingMatch[1].trim(),
			body: body || text.trim(),
		}
	}

	return {
		summary: 'Thinking...',
		body: text.trim(),
	}
}

function buildToolSummary(part: PartRecord): string {
	const bits = ['Tool output', part.tool ?? 'unknown']
	const state = part.state ?? {}
	const title = state.title?.trim() || extractToolTitle(state.input)
	if (title) {
		bits.push(title)
	}
	if (state.status && state.status !== 'completed') {
		bits.push(state.status)
	}
	return bits.join(' · ')
}

function extractToolTitle(input: unknown): string | undefined {
	if (!input || typeof input !== 'object') return undefined
	const filePath = (input as { filePath?: unknown }).filePath
	if (typeof filePath !== 'string' || filePath.length === 0) return undefined
	return basename(filePath)
}

function extractSyntheticToolName(text: string): string | undefined {
	const match = text.match(/^Called the (.+?) tool/)
	return match?.[1]
}

function extractSyntheticToolInput(text: string): unknown {
	const marker = 'input: '
	const index = text.indexOf(marker)
	if (index === -1) return undefined
	const raw = text.slice(index + marker.length).trim()
	try {
		return JSON.parse(raw)
	} catch {
		return raw
	}
}

function parseSyntheticFileDump(
	text: string,
): { path: string; filename: string; content: string } | undefined {
	const pathMatch = text.match(/<path>([\s\S]*?)<\/path>/)
	const contentMatch = text.match(/<content>([\s\S]*?)<\/content>/)
	if (!pathMatch || !contentMatch) {
		return undefined
	}

	return {
		path: pathMatch[1].trim(),
		filename: basename(pathMatch[1].trim()),
		content: contentMatch[1].trim(),
	}
}

function renderDetailsBlock(summary: string, body: string): string {
	return [
		'<details>',
		`<summary>${escapeHtml(summary)}</summary>`,
		'',
		body,
		'',
		'</details>',
	].join('\n')
}

function renderCodeFence(value: unknown, language: string): string {
	const text =
		typeof value === 'string' ? value : JSON.stringify(value, null, 2)
	const fence = text.includes('```') ? '````' : '```'
	return `${fence}${language}\n${text}\n${fence}`
}

function inferFenceLanguage(value: unknown): string {
	return typeof value === 'string' ? 'text' : 'json'
}

function stripInlineToolCallAnnotations(text: string): string {
	return text.replace(/^\[tool_call:[^\n]*\]\n?/gm, '').trim()
}

function getMessageTimestamp(message: MessageRecord): number {
	return message.time?.completed ?? message.time?.created ?? 0
}

function getPartTimestamp(part: PartRecord): number {
	return (
		part.time?.start ??
		part.time?.end ??
		part.state?.time?.start ??
		part.state?.time?.end ??
		0
	)
}

function formatMessageHeading(message: MessageRecord): string {
	const label =
		message.role === 'assistant'
			? message.modelID?.trim() || 'Assistant'
			: capitalize(message.role)

	return `${label} · ${formatAbsoluteTime(getMessageTimestamp(message))}`
}

function capitalize(value: string): string {
	return value.charAt(0).toUpperCase() + value.slice(1)
}

function formatAbsoluteTime(timestamp: number): string {
	if (!timestamp) return 'Unknown'
	return new Date(timestamp).toISOString().replace('.000Z', 'Z')
}

function formatRelativeTime(timestamp: number, now: number): string {
	if (!timestamp) return 'unknown'

	const delta = Math.max(0, now - timestamp)
	const minute = 60_000
	const hour = 60 * minute
	const day = 24 * hour
	const week = 7 * day
	const year = 365 * day

	if (delta < minute) return 'just now'
	if (delta < hour) return `${Math.floor(delta / minute)}m ago`
	if (delta < day) return `${Math.floor(delta / hour)}h ago`
	if (delta < week) return `${Math.floor(delta / day)}d ago`
	if (delta < year) return `${Math.floor(delta / week)}w ago`
	return `${Math.floor(delta / year)}y ago`
}

function slugify(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
}

function escapeHtml(value: string): string {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
}

function listJsonFiles(root: string): string[] {
	if (!existsSync(root)) {
		return []
	}

	const result: string[] = []
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const fullPath = join(root, entry.name)
		if (entry.isDirectory()) {
			result.push(...listJsonFiles(fullPath))
			continue
		}

		if (entry.isFile() && entry.name.endsWith('.json')) {
			result.push(fullPath)
		}
	}
	return result
}

function readJson<T>(path: string): T {
	try {
		return JSON.parse(readFileSync(path, 'utf8')) as T
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error)
		throw new Error(`Failed to read JSON from "${path}": ${reason}`)
	}
}

function parseArgs(argv: string[]): CliOptions {
	const options: CliOptions = {
		legacyStorageExplicit: false,
		storageRoot: DEFAULT_STORAGE_ROOT,
		cwd: process.cwd(),
		stdout: false,
		allSessions: false,
	}

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index]
		const next = argv[index + 1]

		if (arg === '--help' || arg === '-h') {
			printHelp()
			process.exit(0)
		}
		if (arg === '--storage-root' && next) {
			options.legacyStorageExplicit = true
			options.storageRoot = resolve(next)
			index += 1
			continue
		}
		if (arg === '--database-path' && next) {
			options.databasePath = resolve(next)
			index += 1
			continue
		}
		if (arg.startsWith('--storage-root=')) {
			options.legacyStorageExplicit = true
			options.storageRoot = resolve(arg.slice('--storage-root='.length))
			continue
		}
		if (arg.startsWith('--database-path=')) {
			options.databasePath = resolve(arg.slice('--database-path='.length))
			continue
		}
		if (arg === '--session' && next) {
			options.sessionId = next
			index += 1
			continue
		}
		if (arg.startsWith('--session=')) {
			options.sessionId = arg.slice('--session='.length)
			continue
		}
		if (arg === '--action' && next) {
			options.action = validateAction(next)
			index += 1
			continue
		}
		if (arg.startsWith('--action=')) {
			options.action = validateAction(arg.slice('--action='.length))
			continue
		}
		if (arg === '--output' && next) {
			options.outputPath = resolve(next)
			index += 1
			continue
		}
		if (arg.startsWith('--output=')) {
			options.outputPath = resolve(arg.slice('--output='.length))
			continue
		}
		if (arg === '--stdout') {
			options.stdout = true
			continue
		}
		if (arg === '--all') {
			options.allSessions = true
			continue
		}

		throw new Error(`Unknown argument: ${arg}`)
	}

	return options
}

function validateAction(value: string): 'save' | 'gist' {
	if (value === 'save' || value === 'gist') {
		return value
	}
	throw new Error(`Invalid action "${value}". Expected "save" or "gist".`)
}

function printHelp(): void {
	process.stdout.write(
		[
			'Usage: node tools/scripts/opencode-session-transcript.ts [options]',
			'Usage: bun tools/scripts/opencode-session-transcript.ts [options]',
			'',
			'Options:',
			'  --session <id>         Use a specific session ID instead of prompting',
			'  --action <save|gist>   Choose how to persist the transcript',
			'  --output <path>        Override the markdown output path',
			'  --database-path <path> Override the opencode SQLite database path',
			'  --storage-root <path>  Override the opencode storage directory',
			'  --stdout               Print the transcript to stdout and exit',
			'  --all                  List all local sessions instead of current-project matches',
			'  --help                 Show this help text',
			'',
			`Default database path: ${DEFAULT_DATABASE_PATH}`,
			`Default storage root: ${DEFAULT_STORAGE_ROOT}`,
			'',
		].join('\n'),
	)
}

function findProjectScopedSessions(
	sessions: SessionSummary[],
	storageRoot: string,
	cwd: string,
): SessionSummary[] {
	const projects = loadProjects(storageRoot)
	const resolvedCwd = resolve(cwd)
	const matchingProjectIds = new Set<string>()

	for (const record of projects.values()) {
		if (
			(record.worktree && resolve(record.worktree) === resolvedCwd) ||
			(record.sandboxes ?? []).some(
				(sandbox) => resolve(sandbox) === resolvedCwd,
			)
		) {
			matchingProjectIds.add(record.id)
		}
	}

	if (matchingProjectIds.size === 0) {
		return sessions
	}

	return sessions.filter((session) =>
		matchingProjectIds.has(session.projectID ?? ''),
	)
}

async function promptForSelection<T>(
	promptSession: PromptSession,
	question: string,
	options: PromptOption<T>[],
): Promise<T> {
	if (options.length === 0) {
		throw new Error(`No options available for "${question}".`)
	}

	process.stdout.write(`${question}\n\n`)
	for (const [index, option] of options.entries()) {
		process.stdout.write(`${index + 1}. ${option.label}\n`)
	}
	process.stdout.write('\n')

	while (true) {
		const answer = (
			await promptSession.question(
				`Choose 1-${options.length} or q to cancel: `,
			)
		).trim()

		if (answer.toLowerCase() === 'q') {
			throw new Error('Cancelled.')
		}

		const selectedIndex = Number(answer)
		if (
			Number.isInteger(selectedIndex) &&
			selectedIndex >= 1 &&
			selectedIndex <= options.length
		) {
			return options[selectedIndex - 1].value
		}

		process.stdout.write('Invalid selection. Try again.\n')
	}
}

function createPromptSession(): PromptSession {
	if (!process.stdin.isTTY) {
		const bufferedAnswers = readFileSync(0, 'utf8').split(/\r?\n/)
		let answerIndex = 0

		return {
			async question(prompt: string): Promise<string> {
				process.stdout.write(prompt)
				if (answerIndex >= bufferedAnswers.length) {
					throw new Error('No buffered input remaining for prompt.')
				}

				const answer = bufferedAnswers[answerIndex]
				answerIndex += 1
				return answer
			},
			close(): void {},
		}
	}

	const readline = createInterface({
		input: process.stdin,
		output: process.stdout,
	})

	return {
		question(prompt: string): Promise<string> {
			return readline.question(prompt)
		},
		close(): void {
			readline.close()
		},
	}
}

function saveTranscript(path: string, markdown: string): string {
	writeFileSync(path, markdown)
	return path
}

function maybeCopyToClipboardViaOsc52(text: string): void {
	if (
		!process.stderr.isTTY &&
		process.env.OPENCODE_TRANSCRIPT_FORCE_OSC52 !== '1'
	) {
		return
	}

	const encoded = Buffer.from(text, 'utf8').toString('base64')
	process.stderr.write(`\u001B]52;c;${encoded}\u0007`)
}

function uploadTranscriptGist(
	markdown: string,
	session: SessionSummary,
	outputPath?: string,
): string {
	const tempRoot = mkdtempSync(join(tmpdir(), 'opencode-transcript-'))
	const tempPath =
		outputPath ??
		join(tempRoot, basename(buildDefaultOutputPath(tempRoot, session)))

	try {
		writeFileSync(tempPath, markdown)
		return execFileSync(
			'gh',
			[
				'gist',
				'create',
				tempPath,
				'--desc',
				`Opencode transcript: ${session.title}`,
			],
			{
				encoding: 'utf8',
			},
		).trim()
	} finally {
		if (!outputPath) {
			rmSync(tempRoot, { recursive: true, force: true })
		}
	}
}

async function main(argv = process.argv.slice(2)): Promise<void> {
	const options = parseArgs(argv)
	const sourcePath = resolveSourcePath(options)

	if (!existsSync(sourcePath)) {
		throw new Error(`OpenCode data source does not exist: ${sourcePath}`)
	}

	const allSessions = listSessions(sourcePath)
	const sessions = options.allSessions
		? allSessions
		: findProjectScopedSessions(allSessions, sourcePath, options.cwd)

	if (sessions.length === 0) {
		throw new Error(
			`No opencode sessions found under "${options.storageRoot}".`,
		)
	}

	const promptSession =
		options.sessionId === undefined ||
		(!options.stdout && options.action === undefined)
			? createPromptSession()
			: undefined

	try {
		const session =
			options.sessionId !== undefined
				? sessions.find((candidate) => candidate.id === options.sessionId)
				: await promptForSelection(
						// biome-ignore lint/style/noNonNullAssertion: promptSession is guaranteed to be set in interactive mode
						promptSession!,
						'Select an opencode session:',
						sessions.map((candidate) => ({
							label: `${candidate.title} — ${formatRelativeTime(
								candidate.lastMessageAt,
								Date.now(),
							)} — ${candidate.id}`,
							value: candidate,
						})),
					)

		if (!session) {
			throw new Error(`Session "${options.sessionId}" was not found.`)
		}

		const markdown = renderTranscript(sourcePath, session.id)

		if (options.stdout) {
			process.stdout.write(markdown)
			return
		}

		const action =
			options.action ??
			(await promptForSelection(
				// biome-ignore lint/style/noNonNullAssertion: promptSession is guaranteed to be set in interactive mode
				promptSession!,
				'Choose what to do with the transcript:',
				[
					{ label: 'Save as a markdown file', value: 'save' as const },
					{ label: 'Upload as a gist with gh', value: 'gist' as const },
				],
			))

		if (action === 'save') {
			const outputPath =
				options.outputPath ?? buildDefaultOutputPath(options.cwd, session)
			const savedPath = saveTranscript(outputPath, markdown)
			process.stdout.write(`Saved transcript to ${savedPath}\n`)
			return
		}

		const gistUrl = uploadTranscriptGist(markdown, session, options.outputPath)
		maybeCopyToClipboardViaOsc52(gistUrl)
		process.stdout.write(`${gistUrl}\n`)
	} finally {
		promptSession?.close()
	}
}

function resolveSourcePath(options: CliOptions): string {
	if (options.databasePath) {
		return options.databasePath
	}

	if (options.legacyStorageExplicit) {
		return options.storageRoot
	}

	if (existsSync(DEFAULT_DATABASE_PATH)) {
		return DEFAULT_DATABASE_PATH
	}

	return options.storageRoot
}

if (import.meta.main) {
	main().catch((error) => {
		process.stderr.write(
			`${error instanceof Error ? error.message : String(error)}\n`,
		)
		process.exitCode = 1
	})
}
