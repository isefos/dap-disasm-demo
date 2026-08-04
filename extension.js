/*---------------------------------------------------------------------------------------------
 *  Mock debug adapter that reproduces the VS Code Disassembly View source resolution scenarios.
 *  Plain CommonJS on purpose: no build step, no dependencies, no `npm install`.
 *--------------------------------------------------------------------------------------------*/
// @ts-check
'use strict';

const vscode = require('vscode');
const fs = require('fs');

/**
 * The two axes that decide how VS Code resolves the source of a disassembled instruction:
 * whether the adapter claims ownership of the content (`sourceReference` above zero), and
 * whether the path it reports resolves on the machine running the UI.
 */
const SCENARIOS = {
	'A-ref0-path-ok': { sourceReference: 0, pathMode: 'real' },
	'B-ref0-path-missing': { sourceReference: 0, pathMode: 'missing' },
	'C-ref1-path-ok': { sourceReference: 1234, pathMode: 'real' },
	'D-ref1-path-missing': { sourceReference: 1234, pathMode: 'missing' }
};

const DEFAULT_SCENARIO = 'D-ref1-path-missing';
const DEFAULT_MISSING_PATH = '/nonexistent/build-server/demo.c';

/**
 * The whole program, as simple as it can be made:
 *
 *   instruction n  ->  address 0x1000 + n, mnemonic `in`
 *
 * Lines 1-40 map one to one, two instructions each:
 *
 *   source line L  ->  instructions i(2L-2) and i(2L-1)
 *
 * Lines 41-60 are covered by ranges instead, so that a single row has to reserve several source
 * lines. A block spanning N lines carries N instructions. Every line of demo.c spells out which
 * instructions belong to it, so anything else on screen is a bug.
 */
const BASE_ADDRESS = 0x1000;
const BYTES_PER_INSTRUCTION = 1;

/** Lines 1..SINGLE_LINE_LINES get their own instructions, with no `endLine`. */
const SINGLE_LINE_LINES = 40;
const INSTRUCTIONS_PER_LINE = 2;

/** Everything after that is covered by `[firstLine, lastLine]` ranges of increasing width. */
const MULTI_LINE_BLOCKS = [[41, 42], [43, 45], [46, 49], [50, 54], [55, 60]];

/**
 * Instruction index -> the source range it belongs to, built once so that the two halves of the
 * mapping cannot drift apart.
 * @returns {{ line: number, endLine?: number }[]}
 */
function buildInstructionLocations() {
	/** @type {{ line: number, endLine?: number }[]} */
	const locations = [];

	for (let line = 1; line <= SINGLE_LINE_LINES; line++) {
		for (let i = 0; i < INSTRUCTIONS_PER_LINE; i++) {
			locations.push({ line });
		}
	}

	for (const [line, endLine] of MULTI_LINE_BLOCKS) {
		for (let i = 0; i <= endLine - line; i++) {
			locations.push({ line, endLine });
		}
	}

	return locations;
}

const INSTRUCTION_LOCATIONS = buildInstructionLocations();
const INSTRUCTION_COUNT = INSTRUCTION_LOCATIONS.length;

/** Start on the last one-to-one row, so that both halves are on screen at once. */
const START_INDEX = SINGLE_LINE_LINES * INSTRUCTIONS_PER_LINE - 2;

/**
 * @param {number} address
 * @returns {string}
 */
function toHex(address) {
	return '0x' + address.toString(16).padStart(4, '0');
}

/**
 * Instruction index of an address. May fall outside the program: the view scrolls past both
 * ends by asking for a negative `instructionOffset` or for more instructions than exist.
 * @param {number} address
 * @returns {number}
 */
function indexOf(address) {
	return Math.floor((address - BASE_ADDRESS) / BYTES_PER_INSTRUCTION);
}

/**
 * The source range an instruction belongs to, or `undefined` outside the program.
 * @param {number} index
 * @returns {{ line: number, endLine?: number } | undefined}
 */
function locationFor(index) {
	if (index < 0 || index >= INSTRUCTION_COUNT) {
		return undefined;
	}
	return INSTRUCTION_LOCATIONS[index];
}

/** @implements {vscode.DebugAdapter} */
class MockDisassemblyAdapter {

	/**
	 * @param {vscode.DebugConfiguration} configuration
	 * @param {vscode.OutputChannel} output
	 */
	constructor(configuration, output) {
		this._configuration = configuration;
		this._output = output;
		this._scenarioName = SCENARIOS[configuration.scenario] ? configuration.scenario : DEFAULT_SCENARIO;
		this._scenario = SCENARIOS[this._scenarioName];
		this._missingPath = configuration.missingPath || DEFAULT_MISSING_PATH;
		this._seq = 0;
		this._programCounter = BASE_ADDRESS + START_INDEX * BYTES_PER_INSTRUCTION;

		this._onDidSendMessage = new vscode.EventEmitter();
		this.onDidSendMessage = this._onDidSendMessage.event;

		this._output.appendLine('');
		this._output.appendLine(`=== scenario ${this._scenarioName} ===`);
		this._output.appendLine(`  sourceReference: ${this._scenario.sourceReference}`);
		this._output.appendLine(`  reported path:   ${this._reportedPath()}`);
		this._output.appendLine(`  content read from: ${this._configuration.program}`);
	}

	/**
	 * The path the adapter reports to VS Code. In the `missing` scenarios this is deliberately
	 * not the file the content is read from, which is what a remote or a build server produces.
	 * @returns {string}
	 */
	_reportedPath() {
		return this._scenario.pathMode === 'real' ? this._configuration.program : this._missingPath;
	}

	/**
	 * The same `Source` object is reported by `stackTrace` and by `disassemble`, so that any
	 * difference in behaviour between the editor and the Disassembly View is VS Code's alone.
	 * @returns {DebugProtocol.Source}
	 */
	_source() {
		/** @type {any} */
		const source = { name: 'demo.c', path: this._reportedPath() };
		if (this._scenario.sourceReference > 0) {
			source.sourceReference = this._scenario.sourceReference;
		}
		return source;
	}

	/**
	 * Content served over a `source` request. Every line is tagged so that it is obvious at a
	 * glance whether the view rendered the adapter's copy or read the file from disk.
	 * @returns {string}
	 */
	_servedContent() {
		const raw = fs.readFileSync(this._configuration.program, 'utf8');
		return raw.split('\n').map(line => line ? `/* from adapter */ ${line}` : line).join('\n');
	}

	/**
	 * @param {any} message
	 */
	handleMessage(message) {
		if (message.type !== 'request') {
			return;
		}

		const request = message;
		const args = request.arguments || {};
		this._output.appendLine(`--> ${request.command}`);

		switch (request.command) {
			case 'initialize':
				this._respond(request, {
					supportsConfigurationDoneRequest: true,
					supportsDisassembleRequest: true,
					supportsSteppingGranularity: true,
					supportsInstructionBreakpoints: true
				});
				this._event('initialized');
				return;

			case 'launch':
			case 'attach':
			case 'setExceptionBreakpoints':
			case 'configurationDone':
				this._respond(request, {});
				if (request.command === 'configurationDone') {
					this._stop('entry');
				}
				return;

			case 'setBreakpoints':
				this._respond(request, {
					breakpoints: (args.breakpoints || []).map(bp => ({ verified: true, line: bp.line }))
				});
				return;

			case 'setInstructionBreakpoints':
				this._respond(request, {
					breakpoints: (args.breakpoints || []).map(() => ({ verified: true }))
				});
				return;

			case 'threads':
				this._respond(request, { threads: [{ id: 1, name: 'thread 1' }] });
				return;

			case 'stackTrace':
				this._respond(request, {
					stackFrames: [{
						id: 1,
						name: 'demo',
						source: this._source(),
						line: (locationFor(indexOf(this._programCounter)) || { line: 1 }).line,
						column: 1,
						instructionPointerReference: toHex(this._programCounter)
					}],
					totalFrames: 1
				});
				return;

			case 'scopes':
				this._respond(request, { scopes: [] });
				return;

			case 'disassemble':
				this._respond(request, { instructions: this._disassemble(args) });
				return;

			case 'source':
				this._output.appendLine(`    source request for reference ${args.sourceReference}`);
				try {
					this._respond(request, { content: this._servedContent(), mimeType: 'text/x-c' });
				} catch (err) {
					this._respond(request, undefined, false, String(err));
				}
				return;

			case 'continue':
				this._respond(request, { allThreadsContinued: true });
				this._stop('breakpoint');
				return;

			case 'next':
			case 'stepIn':
			case 'stepOut':
				// Advance the program counter so the view has to re-render and re-resolve.
				this._programCounter += BYTES_PER_INSTRUCTION;
				this._respond(request, {});
				this._stop('step');
				return;

			case 'evaluate':
				this._respond(request, { result: 'mock', variablesReference: 0 });
				return;

			case 'disconnect':
			case 'terminate':
				this._respond(request, {});
				this._event('terminated');
				return;

			default:
				this._respond(request, {});
				return;
		}
	}

	/**
	 * @param {any} args
	 * @returns {DebugProtocol.DisassembledInstruction[]}
	 */
	_disassemble(args) {
		const base = Number(BigInt(args.memoryReference)) + (args.offset || 0);
		const instructionOffset = args.instructionOffset || 0;
		const count = args.instructionCount;
		const source = this._source();

		const instructions = [];
		for (let i = 0; i < count; i++) {
			const address = base + (instructionOffset + i) * BYTES_PER_INSTRUCTION;
			const index = indexOf(address);
			const location = locationFor(index);
			/** @type {any} */
			const instruction = { address: toHex(address), instruction: `i${index}` };
			if (location) {
				// Outside the program there is no source, which is legal and keeps the mapping honest.
				instruction.location = source;
				instruction.line = location.line;
				if (location.endLine !== undefined) {
					instruction.endLine = location.endLine;
				}
			}
			instructions.push(instruction);
		}

		this._output.appendLine(`    ${count} instructions from ${instructions[0].address} to ${instructions[count - 1].address}`);
		return instructions;
	}

	/**
	 * @param {string} reason
	 */
	_stop(reason) {
		this._event('stopped', { reason, threadId: 1, allThreadsStopped: true });
	}

	/**
	 * @param {any} request
	 * @param {any} body
	 * @param {boolean} [success]
	 * @param {string} [message]
	 */
	_respond(request, body, success = true, message = undefined) {
		this._send({
			seq: ++this._seq,
			type: 'response',
			request_seq: request.seq,
			command: request.command,
			success,
			message,
			body
		});
	}

	/**
	 * @param {string} event
	 * @param {any} [body]
	 */
	_event(event, body = undefined) {
		this._send({ seq: ++this._seq, type: 'event', event, body });
	}

	/**
	 * @param {any} message
	 */
	_send(message) {
		if (message.type === 'event') {
			this._output.appendLine(`<-- event ${message.event}`);
		} else if (!message.success) {
			this._output.appendLine(`<-- ${message.command} FAILED ${message.message}`);
		}
		this._onDidSendMessage.fire(message);
	}

	dispose() {
		this._onDidSendMessage.dispose();
	}
}

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
	const output = vscode.window.createOutputChannel('Mock Disassembly Adapter');
	context.subscriptions.push(output);

	context.subscriptions.push(vscode.debug.registerDebugAdapterDescriptorFactory('mock-disasm', {
		createDebugAdapterDescriptor(session) {
			output.show(true);
			return new vscode.DebugAdapterInlineImplementation(new MockDisassemblyAdapter(session.configuration, output));
		}
	}));
}

function deactivate() { }

module.exports = { activate, deactivate };
