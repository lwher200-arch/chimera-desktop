'use strict';
const { test } = require('node:test');
const run = require('./data-chain.js');

test('个人数据链 P0：哈希链/篡改检出/断链/回放/接线入链', run);
