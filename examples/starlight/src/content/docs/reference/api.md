---
title: API reference
description: Functions and options exposed by the sample tool.
sidebar:
  order: 1
---

## `createServer(options)`

Creates and starts a server. It returns a handle you can use to stop it.

```ts title="server.ts" {3,5-6} ins={8} del={9}
import { createServer } from 'sample';

const server = createServer({
	port: 4000,
	verbose: true,
	logLevel: 'info',
});
server.on('ready', () => console.log('ready'));
server.on('error', () => console.log('oops'));
```

## Options

| Option     | Type      | Default  | Description                   |
| ---------- | --------- | -------- | ----------------------------- |
| `port`     | `number`  | `4000`   | The port to listen on.        |
| `verbose`  | `boolean` | `false`  | Print debug output.           |
| `logLevel` | `string`  | `"info"` | One of `info`, `warn`, `error`. |

## A longer example

The example below is long on purpose, so a PR can change only part of it.

```js title="long-example.js" showLineNumbers {4,12} mark="retry"
import { createServer } from 'sample';

const options = {
	port: 4000,
	verbose: false,
	logLevel: 'info',
	timeout: 30_000,
};

function startWithRetry(attempts) {
	for (let i = 0; i < attempts; i++) {
		try {
			return createServer(options);
		} catch (error) {
			console.warn(`attempt ${i + 1} failed`, error);
		}
	}
	throw new Error('could not start');
}

const server = startWithRetry(3);

server.on('request', (req) => {
	console.log(req.method, req.url);
});

server.on('close', () => {
	console.log('closed');
});

process.on('SIGINT', () => {
	server.close();
});
```
