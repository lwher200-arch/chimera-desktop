'use strict';
/**
 * lib/devSurface.stub.js — 社区 flavor 空桩（P3 第 2 期步骤 1）。
 *
 * 步骤 5 构建接线时以本文件同名替换 lib/devSurface.js：不注册
 * 任何通道、不启动任何服务、事件钩子为空操作。接口与真实现一致：
 * createChainEvent / registerApi / register。
 */
function createChainEvent() {
  return function chainEvent() {};
}
function registerApi() {}
function register() {}

module.exports = { createChainEvent, registerApi, register };
