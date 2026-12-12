import * as assert from "node:assert";
import { fork } from "node:child_process";
import { once } from "node:events";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	createMessageConnection,
	IPCMessageReader,
	IPCMessageWriter,
	type PublishDiagnosticsParams,
} from "vscode-languageserver/node";

suite("language server lifecycle", () => {
	test("opening, typing, disabling lint and requesting disabled fixes", async () => {
		const child = fork(path.join(__dirname, "../../server/server.js"), [
			"--node-ipc",
		]);
		const client = createMessageConnection(
			new IPCMessageReader(child),
			new IPCMessageWriter(child),
		);
		const settings = {
			path: process.execPath,
			enableLint: true,
			enableFix: false,
			enableFormat: false,
			runOnOpen: false,
			runOnType: true,
			debounceMs: 5,
			maxFileSizeKb: 1,
		};
		const uri = "file:///test.sql";
		const reports: PublishDiagnosticsParams[] = [];
		client.onRequest("workspace/configuration", () => [settings]);
		client.onRequest("client/registerCapability", () => null);
		client.onNotification(
			"textDocument/publishDiagnostics",
			(params: PublishDiagnosticsParams) => {
				reports.push(params);
			},
		);
		client.listen();
		try {
			await client.sendRequest("initialize", {
				processId: process.pid,
				rootUri: null,
				capabilities: {
					workspace: { configuration: true, workspaceFolders: true },
				},
			});
			await client.sendNotification("initialized", {});
			// Exceed the size limit so an automatic lint emits a diagnostic without a CLI.
			const text = "SELECT 1;".repeat(200);
			await client.sendNotification("textDocument/didOpen", {
				textDocument: { uri, version: 1, text, languageId: "sql" },
			});
			const range = {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 1 },
			};
			const actions = await client.sendRequest("textDocument/codeAction", {
				textDocument: { uri },
				range,
				context: {
					diagnostics: [
						{
							source: "tsqlrefine",
							message: "example",
							range,
							data: { fixable: true },
						},
					],
				},
			});
			assert.strictEqual(actions, null);
			await delay(80);
			assert.strictEqual(reports.length, 0);
			await client.sendNotification("textDocument/didChange", {
				textDocument: { uri, version: 2 },
				contentChanges: [{ text: `${text} ` }],
			});
			for (let i = 0; i < 100 && !reports.length; i++) await delay(10);
			assert.strictEqual(
				reports[0]?.diagnostics[0]?.code,
				"lint-skipped-file-too-large",
			);
			settings.enableLint = false;
			await client.sendNotification("workspace/didChangeConfiguration", {
				settings: { tsqlrefine: settings },
			});
			for (let i = 0; i < 100 && reports.length < 2; i++) await delay(10);
			assert.deepStrictEqual(reports[1]?.diagnostics, []);
			// Disabled operations must reject direct command requests too.
			for (const operation of ["lint", "format", "fix"]) {
				const result = await client.sendRequest<{ ok: boolean }>(
					`tsqlrefine/${operation}Document`,
					{ uri },
				);
				assert.strictEqual(result.ok, false, operation);
			}
			await client.sendNotification("textDocument/didClose", {
				textDocument: { uri },
			});
			// Let Node flush the child process coverage before the test finishes.
			await client.sendRequest("shutdown");
			const exited = once(child, "exit", { signal: AbortSignal.timeout(2000) });
			await client.sendNotification("exit");
			assert.deepStrictEqual(await exited, [0, null]);
		} finally {
			client.dispose();
			if (child.exitCode === null && child.signalCode === null) child.kill();
		}
	});
});
