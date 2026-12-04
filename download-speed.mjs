import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { performance } from "node:perf_hooks";

const requestCount = 10;
const requestTimeoutMs = 60_000;

const networkErrorMessages = new Map([
	["ENOTFOUND", "DNS lookup failed"],
	["EAI_AGAIN", "Temporary DNS lookup failure"],
	["ECONNREFUSED", "Connection refused"],
	["ECONNRESET", "Connection reset"],
	["ETIMEDOUT", "Network operation timed out"],
]);

function describeError(error) {
	const message = networkErrorMessages.get(error.code) ?? error.message;
	return error.code ? `${message} (${error.code})` : message;
}

function requestFile(url, signal) {
	const get = url.protocol === "https:" ? httpsGet : httpGet;

	return new Promise((resolve, reject) => {
		const request = get(url, { signal }, resolve);
		request.once("error", reject);
		request.once("upgrade", (response, socket) => {
			socket.destroy();
			reject(
				new Error(`HTTP ${response.statusCode}: expected a file response`),
			);
		});
	});
}

function describeHttpStatus(statusCode) {
	if ([301, 302, 303, 307, 308].includes(statusCode)) {
		return `HTTP ${statusCode}: redirect. Use the final file URL.`;
	}
	if (statusCode === 206) {
		return "HTTP 206: server returned a partial response";
	}
	return `HTTP ${statusCode}: expected HTTP 200`;
}

export async function downloadFile(url, timeoutMs = requestTimeoutMs) {
	const signal = AbortSignal.timeout(timeoutMs);
	const startedAt = performance.now();

	try {
		const response = await requestFile(url, signal);
		if (response.statusCode !== 200) {
			response.destroy();
			throw new Error(describeHttpStatus(response.statusCode));
		}

		let bytes = 0;
		try {
			for await (const chunk of response) {
				bytes += chunk.length;
			}
		} catch (error) {
			throw new Error(`Response interrupted: ${describeError(error)}`, {
				cause: error,
			});
		}

		if (!response.complete) throw new Error("Response incomplete");
		if (bytes === 0) throw new Error("Response body is empty");

		return { bytes, durationMs: performance.now() - startedAt };
	} catch (error) {
		if (signal.aborted) {
			throw new Error(`Request timed out after ${timeoutMs / 1000} s`, {
				cause: error,
			});
		}
		throw error;
	}
}

function parseUrl(args) {
	if (args.length === 1) {
		const url = URL.parse(args[0]);
		if (url?.protocol === "http:" || url?.protocol === "https:") return url;
	}

	throw new Error("Usage: node download-speed.mjs <direct HTTP(S) URL>");
}

async function main(args) {
	const url = parseUrl(args);
	let totalBytes = 0;
	let totalDurationMs = 0;

	for (let requestNumber = 1; requestNumber <= requestCount; requestNumber++) {
		try {
			const { bytes, durationMs } = await downloadFile(url);
			totalBytes += bytes;
			totalDurationMs += durationMs;
		} catch (error) {
			throw new Error(
				`Request ${requestNumber}/${requestCount}: ${describeError(error)}`,
				{ cause: error },
			);
		}
	}

	const averageDurationMs = totalDurationMs / requestCount;
	const speedMbps = (totalBytes * 8) / (totalDurationMs * 1000);

	console.log(`Average request time: ${averageDurationMs.toFixed(2)} ms`);
	console.log(`Total downloaded: ${totalBytes} bytes`);
	console.log(`Download speed: ${speedMbps.toFixed(2)} Mbps`);
}

if (import.meta.main) {
	try {
		await main(process.argv.slice(2));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
