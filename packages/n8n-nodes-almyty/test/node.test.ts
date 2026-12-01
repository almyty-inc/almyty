import { describe, expect, it, vi } from 'vitest';
import type { IExecuteFunctions, IHttpRequestOptions, ILoadOptionsFunctions } from 'n8n-workflow';

// The node waits between polls with n8n's own sleep; these tests do not.
vi.mock('n8n-workflow', async (importOriginal) => ({
	...(await importOriginal<typeof import('n8n-workflow')>()),
	sleep: vi.fn(async () => undefined),
}));

import { Almyty } from '../nodes/Almyty/Almyty.node';
import { AlmytyApi } from '../credentials/AlmytyApi.credentials';

const CREDENTIALS = { baseUrl: 'https://api.almyty.com/', apiKey: 'almyty_test', appUrl: '' };

type Handler = (options: IHttpRequestOptions) => unknown;

/** Just enough of n8n's execute context for the node. */
function executeContext(params: Record<string, unknown>, handler: Handler, continueOnFail = false) {
	const http = vi.fn(async (_credential: string, options: IHttpRequestOptions) => handler(options));
	const ctx = {
		getInputData: () => [{ json: {} }],
		getCredentials: vi.fn(async () => CREDENTIALS),
		getNodeParameter: (name: string, _i: number, fallback?: unknown) => (name in params ? params[name] : fallback),
		getNode: () => ({ id: 'n1', name: 'almyty', type: '@almyty/n8n-nodes-almyty.almyty', typeVersion: 1, position: [0, 0], parameters: {} }),
		continueOnFail: () => continueOnFail,
		helpers: { httpRequestWithAuthentication: http },
	};
	return { ctx: ctx as unknown as IExecuteFunctions, http };
}

function autonomousApi(finalRun: Record<string, unknown>): Handler {
	return (o) => {
		const url = String(o.url);
		if (o.method === 'GET' && url.endsWith('/agents/a-1')) {
			return { success: true, data: { id: 'a-1', name: 'Researcher', mode: 'autonomous', status: 'active' } };
		}
		if (o.method === 'POST') return { success: true, data: { id: 'run-1', status: 'running' } };
		return { success: true, data: { id: 'run-1', ...finalRun } };
	};
}

const PARAMS = { agentId: 'a-1', input: 'What is 6 x 7?', waitForResult: true, maxWaitSeconds: 300 };

describe('Almyty node execute', () => {
	it('runs the agent with the saved credential and returns the answer', async () => {
		const { ctx, http } = executeContext(
			PARAMS,
			autonomousApi({ status: 'completed', output: '42', totalCost: 0.001, executionTime: 1200 }),
		);
		const [items] = await new Almyty().execute.call(ctx);
		expect(items).toEqual([
			{
				json: { runId: 'run-1', status: 'completed', output: '42', cost: 0.001, durationMs: 1200 },
				pairedItem: { item: 0 },
			},
		]);
		expect(http.mock.calls.every(([credential]) => credential === 'almytyApi')).toBe(true);
		expect(http.mock.calls[1][1]).toMatchObject({
			method: 'POST',
			url: 'https://api.almyty.com/agents/a-1/runs',
			body: { input: 'What is 6 x 7?' },
		});
	});

	it('a failed run is a node error carrying the run’s message', async () => {
		const { ctx } = executeContext(PARAMS, autonomousApi({ status: 'failed', error: 'No model is connected' }));
		await expect(new Almyty().execute.call(ctx)).rejects.toThrow('The agent run did not complete: No model is connected');
	});

	it('a failed run with Continue On Fail becomes an output item instead', async () => {
		const { ctx } = executeContext(PARAMS, autonomousApi({ status: 'failed', error: 'No model is connected' }), true);
		const [items] = await new Almyty().execute.call(ctx);
		expect(items[0].json).toEqual({
			runId: 'run-1',
			status: 'failed',
			error: 'No model is connected',
			runUrl: 'https://app.almyty.com/agents/a-1/runs/run-1',
		});
	});

	it('wait off returns the run as it started, without polling', async () => {
		const { ctx, http } = executeContext({ ...PARAMS, waitForResult: false }, autonomousApi({ status: 'completed' }));
		const [items] = await new Almyty().execute.call(ctx);
		expect(items[0].json).toEqual({
			runId: 'run-1',
			status: 'running',
			runStatus: 'running',
			runUrl: 'https://app.almyty.com/agents/a-1/runs/run-1',
		});
		expect(http).toHaveBeenCalledTimes(2);
	});

	/** An autonomous agent whose start already answers with a settled run. */
	function startsAs(run: Record<string, unknown>): Handler {
		return (o) => {
			if (o.method === 'GET') {
				return { success: true, data: { id: 'a-1', name: 'Researcher', mode: 'autonomous', status: 'active' } };
			}
			return { success: true, data: { id: 'run-1', ...run } };
		};
	}

	it('wait off: a start that already failed is a node error', async () => {
		const { ctx } = executeContext({ ...PARAMS, waitForResult: false }, startsAs({ status: 'failed', error: 'Out of credit' }));
		await expect(new Almyty().execute.call(ctx)).rejects.toThrow('The agent run did not complete: Out of credit');
	});

	it('wait off: a failed start with Continue On Fail becomes an output item', async () => {
		const { ctx } = executeContext({ ...PARAMS, waitForResult: false }, startsAs({ status: 'cancelled' }), true);
		const [items] = await new Almyty().execute.call(ctx);
		expect(items[0].json).toMatchObject({ runId: 'run-1', status: 'cancelled' });
	});

	it('passes Max Wait to a workflow agent’s /invoke as its timeout, waiting or not', async () => {
		for (const waitForResult of [true, false]) {
			const { ctx, http } = executeContext({ ...PARAMS, agentId: 'w-1', waitForResult, maxWaitSeconds: 20 }, (o) =>
				o.method === 'GET'
					? { success: true, data: { id: 'w-1', name: 'Summariser', mode: 'workflow', status: 'active' } }
					: { success: true, data: { id: 'exec-1', status: 'completed', output: 'done' } },
			);
			const [items] = await new Almyty().execute.call(ctx);
			expect(items[0].json).toMatchObject({ status: 'completed', output: 'done' });
			expect(http.mock.calls[1][1]).toMatchObject({ url: 'https://api.almyty.com/agents/w-1/invoke', timeout: 20_000 });
		}
	});

	/** An autonomous agent whose run waits for approval, then completes. */
	function approvedLater(): Handler {
		let polls = 0;
		return (o) => {
			const url = String(o.url);
			if (o.method === 'GET' && url.endsWith('/agents/a-1')) {
				return { success: true, data: { id: 'a-1', name: 'Researcher', mode: 'autonomous', status: 'active' } };
			}
			if (o.method === 'POST') return { success: true, data: { id: 'run-1', status: 'running' } };
			polls++;
			return polls < 3
				? { success: true, data: { id: 'run-1', status: 'waiting_approval' } }
				: { success: true, data: { id: 'run-1', status: 'completed', output: 'Approved answer' } };
		};
	}

	it('If the Run Needs a Person, left as it is, returns the waiting status at once', async () => {
		const { ctx, http } = executeContext(PARAMS, approvedLater());
		const [items] = await new Almyty().execute.call(ctx);
		expect(items[0].json).toMatchObject({ status: 'waiting_approval', waitingFor: 'approval', runId: 'run-1' });
		expect(http).toHaveBeenCalledTimes(3);
	});

	it('If the Run Needs a Person set to Keep Waiting returns the answer after the approval', async () => {
		const { ctx, http } = executeContext({ ...PARAMS, ifRunNeedsPerson: 'keepWaiting' }, approvedLater());
		const [items] = await new Almyty().execute.call(ctx);
		expect(items[0].json).toMatchObject({ status: 'completed', output: 'Approved answer', runId: 'run-1' });
		expect(http).toHaveBeenCalledTimes(5);
	});

	const RESUME = 'https://n8n.example.test/webhook-waiting/77?signature=tok';

	it('Resume a Wait Node hands this execution’s resume URL to almyty and returns at once', async () => {
		const { ctx, http } = executeContext({ ...PARAMS, ifRunNeedsPerson: 'resumeWaitNode' }, approvedLater());
		const evaluate = vi.fn(() => RESUME);
		Object.assign(ctx, { evaluateExpression: evaluate });
		const [items] = await new Almyty().execute.call(ctx);
		expect(evaluate).toHaveBeenCalledWith('{{ $execution.resumeUrl }}', 0);
		expect(http.mock.calls[1][1]).toMatchObject({ method: 'POST', body: { input: 'What is 6 x 7?', callbackUrl: RESUME } });
		expect(http).toHaveBeenCalledTimes(2);
		expect(items[0].json).toMatchObject({ runId: 'run-1', status: 'running' });
	});

	it('Resume a Wait Node refuses more than one item: one Wait node can be carried on once', async () => {
		const { ctx, http } = executeContext({ ...PARAMS, ifRunNeedsPerson: 'resumeWaitNode' }, approvedLater());
		Object.assign(ctx, { evaluateExpression: () => RESUME, getInputData: () => [{ json: {} }, { json: {} }] });
		await expect(new Almyty().execute.call(ctx)).rejects.toThrow('one item at a time');
		expect(http).not.toHaveBeenCalled();
	});

	it('the other choices do not read the resume URL', async () => {
		const { ctx } = executeContext({ ...PARAMS, ifRunNeedsPerson: 'keepWaiting' }, approvedLater());
		const evaluate = vi.fn(() => RESUME);
		Object.assign(ctx, { evaluateExpression: evaluate });
		await new Almyty().execute.call(ctx);
		expect(evaluate).not.toHaveBeenCalled();
	});

	/** A workflow agent that answers its one /invoke call. */
	const workflowApi: Handler = (o) =>
		o.method === 'GET'
			? { success: true, data: { id: 'w-1', name: 'Expenses', mode: 'workflow', status: 'active' } }
			: { success: true, data: { id: 'exec-1', status: 'completed', output: 'filed' } };
	const WORKFLOW_PARAMS = { ...PARAMS, agentId: 'w-1' };

	it('Input Type left unset sends the text, as before: input.message for a workflow agent', async () => {
		const { ctx, http } = executeContext({ ...WORKFLOW_PARAMS, input: 'Summarise this' }, workflowApi);
		await new Almyty().execute.call(ctx);
		expect(http.mock.calls[1][1].body).toEqual({ input: { message: 'Summarise this' } });
	});

	it('Input Type Fields sends each field in input, for a workflow agent’s {{input.amount}}', async () => {
		const { ctx, http } = executeContext(
			{
				...WORKFLOW_PARAMS,
				inputType: 'fields',
				'fields.field': [
					{ name: 'amount', value: 120 },
					{ name: 'tag', value: 'travel' },
				],
			},
			workflowApi,
		);
		const [items] = await new Almyty().execute.call(ctx);
		expect(http.mock.calls[1][1]).toMatchObject({
			method: 'POST',
			url: 'https://api.almyty.com/agents/w-1/invoke',
		});
		expect(http.mock.calls[1][1].body).toEqual({ input: { amount: 120, tag: 'travel' } });
		expect(items[0].json).toMatchObject({ status: 'completed', output: 'filed' });
	});

	it('Input Type JSON sends the object’s keys as fields', async () => {
		const { ctx, http } = executeContext(
			{ ...WORKFLOW_PARAMS, inputType: 'json', jsonInput: '{"amount": 120, "tag": "travel"}' },
			workflowApi,
		);
		await new Almyty().execute.call(ctx);
		expect(http.mock.calls[1][1].body).toEqual({ input: { amount: 120, tag: 'travel' } });
	});

	it('Input Type JSON that is not an object fails the step before anything is sent', async () => {
		const { ctx, http } = executeContext({ ...WORKFLOW_PARAMS, inputType: 'json', jsonInput: '[1, 2]' }, workflowApi);
		await expect(new Almyty().execute.call(ctx)).rejects.toThrow('has to be one object');
		expect(http).not.toHaveBeenCalled();
	});

	it('Fields reach an autonomous agent as name: value lines', async () => {
		const { ctx, http } = executeContext(
			{ ...PARAMS, inputType: 'fields', 'fields.field': [{ name: 'amount', value: 120 }, { name: 'tag', value: 'travel' }] },
			autonomousApi({ status: 'completed', output: 'ok' }),
		);
		await new Almyty().execute.call(ctx);
		expect(http.mock.calls[1][1]).toMatchObject({
			url: 'https://api.almyty.com/agents/a-1/runs',
			body: { input: 'amount: 120\ntag: travel' },
		});
	});
});

describe('Almyty node description', () => {
	const properties = new Almyty().description.properties;

	it('offers the person-wait choice, defaulting to the old behaviour, shown only while waiting for the result', () => {
		const option = properties.find((p) => p.name === 'ifRunNeedsPerson');
		expect(option?.displayName).toBe('If the Run Needs a Person');
		expect(option?.default).toBe('returnStatus');
		expect(option?.options?.map((o) => ('value' in o ? o.value : undefined))).toEqual(['returnStatus', 'keepWaiting', 'resumeWaitNode']);
		expect(option?.displayOptions?.show?.waitForResult).toEqual([true]);
	});

	it('offers Input Type Text, Fields and JSON, defaulting to Text, each showing its own field', () => {
		const inputType = properties.find((p) => p.name === 'inputType');
		expect(inputType?.default).toBe('text');
		expect(inputType?.options?.map((o) => ('value' in o ? o.value : undefined))).toEqual(['fields', 'json', 'text']);
		const shownFor = (name: string) => properties.find((p) => p.name === name)?.displayOptions?.show?.inputType;
		expect(shownFor('input')).toEqual(['text']);
		expect(shownFor('fields')).toEqual(['fields']);
		expect(shownFor('jsonInput')).toEqual(['json']);
	});

	it('bounds Max Wait at 24 hours and says so', () => {
		const maxWait = properties.find((p) => p.name === 'maxWaitSeconds');
		expect(maxWait?.typeOptions?.maxValue).toBe(86400);
		expect(maxWait?.description).toContain('at most 86400 (24 hours)');
	});
});

describe('Almyty node agent list', () => {
	it('lists the organization’s agents from the credential’s base URL', async () => {
		const http = vi.fn(async () => ({
			success: true,
			data: [{ id: 'a-1', name: 'Researcher', mode: 'autonomous', status: 'active' }],
			pagination: { totalPages: 1 },
		}));
		const ctx = {
			getCredentials: async () => CREDENTIALS,
			helpers: { httpRequestWithAuthentication: http },
		} as unknown as ILoadOptionsFunctions;
		const options = await new Almyty().methods.loadOptions.getAgents.call(ctx);
		expect(options).toEqual([{ name: 'Researcher', value: 'a-1', description: 'Autonomous agent' }]);
		expect(http).toHaveBeenCalledWith('almytyApi', expect.objectContaining({ url: 'https://api.almyty.com/agents' }));
	});
});

describe('almyty API credential', () => {
	const credential = new AlmytyApi();
	it('sends the key as a bearer token and tests it against the agent list', () => {
		expect(credential.authenticate).toEqual({
			type: 'generic',
			properties: { headers: { Authorization: '=Bearer {{$credentials.apiKey}}' } },
		});
		expect(credential.test.request.url).toBe('/agents');
		expect(credential.properties.find((p) => p.name === 'baseUrl')?.default).toBe('https://api.almyty.com');
	});
});
