'use strict';
const { test } = require('node:test');
const run = require('./dev-complete.js');

test('勾选提交、保存预览与真 PTY', run);
