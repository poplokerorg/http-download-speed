import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { downloadFile } from "./download-speed.mjs";

const execFileAsync = promisify(execFile);
const script = fileURLToPath(new URL("./download-speed.mjs", import.meta.url));

function runCli(...args) {
	return execFileAsync(process.execPath, [script, ...args], { timeout: 5000 });
}

async function startServer(t, handler) {
	const server = createServer(handler);
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	t.after(() => {
		server.closeAllConnections();
		return new Promise((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
	});
	return server;
}

function serverUrl(server) {
	return `http://127.0.0.1:${server.address().port}/file`;
}

async function assertCliFailure(args, expectedMessage) {
	await assert.rejects(runCli(...args), (error) => {
		assert.equal(error.code, 1);
		assert.equal(error.stdout, "");
		if (typeof expectedMessage === "string") {
			assert.equal(error.stderr.trimEnd(), expectedMessage);
		} else {
			assert.match(error.stderr, expectedMessage);
		}
		return true;
	});
}

test("downloads ten complete binary responses in sequence and reports the metrics", async (t) => {
	const chunk = Buffer.alloc(16_384, 0xff);
	let requests = 0;
	let responsesInProgress = 0;
	let overlappingResponses = 0;
	const server = await startServer(t, (request, response) => {
		assert.equal(request.method, "GET");
		assert.equal(request.url, "/file");
		requests++;
		if (responsesInProgress > 0) overlappingResponses++;
		responsesInProgress++;

		// Keep the body open after the first chunk to catch clients that only wait for headers.
		response.write(chunk);
		setTimeout(() => {
			responsesInProgress--;
			response.end(chunk);
		}, 30);
	});

	const { stdout, stderr } = await runCli(serverUrl(server));
	assert.equal(stderr, "");
	assert.equal(requests, 10);
	assert.equal(overlappingResponses, 0);

	const lines = stdout.trim().split("\n");
	assert.equal(lines.length, 3);
	const [averageLine, bytesLine, speedLine] = lines;
	const averageMatch = /^Average request time: (\d+\.\d{2}) ms$/.exec(
		averageLine,
	);
	const speedMatch = /^Download speed: (\d+\.\d{2}) Mbps$/.exec(speedLine);
	assert.ok(averageMatch);
	assert.ok(speedMatch);
	const averageMs = Number(averageMatch[1]);
	const speedMbps = Number(speedMatch[1]);
	const expectedBytes = 10 * 2 * chunk.length;
	assert.equal(bytesLine, `Total downloaded: ${expectedBytes} bytes`);
	assert.ok(averageMs >= 25);
	assert.ok(
		Math.abs(speedMbps - (expectedBytes * 8) / (averageMs * 10_000)) < 0.02,
	);
});

for (const args of [
	[],
	["bad-url"],
	["file:///tmp/file"],
	["http://localhost", "extra"],
]) {
	test(`rejects invalid arguments ${JSON.stringify(args)}`, async () => {
		await assertCliFailure(args, /^Usage: node download-speed\.mjs/);
	});
}

for (const [status, message] of [
	[200, "Response body is empty"],
	[206, "HTTP 206: server returned a partial response"],
	[302, "HTTP 302: redirect. Use the final file URL."],
	[404, "HTTP 404: expected HTTP 200"],
	[429, "HTTP 429: expected HTTP 200"],
	[503, "HTTP 503: expected HTTP 200"],
]) {
	test(`stops immediately on ${message}`, async (t) => {
		let requests = 0;
		const server = await startServer(t, (_request, response) => {
			requests++;
			response.writeHead(status, { Location: "/file" });
			response.end();
		});

		await assertCliFailure([serverUrl(server)], `Request 1/10: ${message}`);
		assert.equal(requests, 1);
	});
}

for (const headers of [{ "Content-Length": "32" }, {}]) {
	test(`discards incomplete downloads ${JSON.stringify(headers)}`, async (t) => {
		let requests = 0;
		const server = await startServer(t, (_request, response) => {
			requests++;
			if (requests < 3) {
				response.end("complete file");
				return;
			}

			response.writeHead(200, headers);
			response.write("partial body", () => response.socket.end());
		});

		await assertCliFailure(
			[serverUrl(server)],
			/^Request 3\/10: Response interrupted: .*ECONNRESET/m,
		);
		assert.equal(requests, 3);
	});
}

for (const sendFirstChunk of [false, true]) {
	test(`times out ${sendFirstChunk ? "while reading the body" : "waiting for headers"}`, async (t) => {
		let requests = 0;
		const server = await startServer(t, (_request, response) => {
			requests++;
			if (sendFirstChunk) response.write("first chunk");
		});

		await assert.rejects(downloadFile(new URL(serverUrl(server)), 200), {
			message: "Request timed out after 0.2 s",
		});
		assert.equal(requests, 1);
	});
}

test("reports a refused TCP connection", async () => {
	const server = createServer();
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const url = serverUrl(server);
	await new Promise((resolve) => server.close(resolve));

	await assertCliFailure(
		[url],
		/^Request 1\/10: Connection refused \(ECONNREFUSED\)/,
	);
});
