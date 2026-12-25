'use strict';
const { test } = require('node:test');
const run = require('./operate-p1.js');

test('AI 操作面 P1：成员拒绝/硬门/冲突/过期/幂等/取消/批量展开/密钥零泄漏', run);
