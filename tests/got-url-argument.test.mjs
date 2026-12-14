import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import got from 'got';
import { Framework, util, adapters } from '../index.js';

// got 16 rejects a `url` key inside an options object, so every call must pass it positionally.
const withServer = async run => {
    const requests = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            requests.push({ method: req.method, url: req.url, body });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        return await run({ baseUrl: `http://127.0.0.1:${server.address().port}`, requests });
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
};

test('got rejects a url given inside an options object', () => {
    assert.throws(
        () => got({ url: 'http://127.0.0.1:1/', retry: { limit: 0 } }),
        error => error instanceof TypeError && /url. option is not supported/.test(error.message)
    );
});

test('Framework.query posts to the controller url', async () => {
    const { requests, result } = await withServer(async ({ baseUrl, requests }) => {
        const framework = new Framework({});
        framework.serverUrl = baseUrl;
        const result = await framework.query({ controller: 'Login', params: { username: 'u', password: 'p' } });
        return { requests, result };
    });
    assert.deepEqual(result, { success: true });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, '/Controllers/Login.ashx');
    assert.equal(requests[0].body, 'username=u&password=p');
});

test('util.request sends the url it was given in its options', async () => {
    const { requests, response } = await withServer(async ({ baseUrl, requests }) => {
        const response = await util.request({ url: `${baseUrl}/services/ping`, method: 'GET' });
        return { requests, response };
    });
    assert.equal(response.statusCode, 200);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].url, '/services/ping');
});

test('the got request adapter sends json to the url it was given', async () => {
    const { requests, result } = await withServer(async ({ baseUrl, requests }) => {
        const adapter = new adapters.request.Got(got);
        const result = await adapter.getJson({ url: `${baseUrl}/inference`, body: { prompt: 'hi' }, http2: false });
        return { requests, result };
    });
    assert.deepEqual(result, { success: true });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, '/inference');
    assert.deepEqual(JSON.parse(requests[0].body), { prompt: 'hi' });
});
