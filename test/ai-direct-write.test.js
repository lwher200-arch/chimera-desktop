'use strict';
const { test } = require('node:test');
const run = require('./ai-direct-write.js');

test('AI 改码直写：成员拒绝/密钥/hash 冲突/取消不写/部分确认/回滚', run);
