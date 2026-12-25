import 'reflect-metadata';

import { Controller, Module, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { ProblemFilter } from '../../src/common/problem.filter';

/**
 * H55: API'nin `pnpm dev` ve e2e'deki gibi `tsx` altında koşan en küçük hali (http-runtime.spec.ts başlatır).
 * test/ tsconfig "include" dışında: tsx eski tip dekoratör sözdizimini burada çevirmez, dekoratörler elle uygulanır.
 */
class EchoController {
  echo() {
    return { ok: true };
  }
}
Post('echo')(EchoController.prototype, 'echo', Object.getOwnPropertyDescriptor(EchoController.prototype, 'echo')!);
Controller()(EchoController);
class EchoModule {}
Module({ controllers: [EchoController] })(EchoModule);

async function main() {
  const app = await NestFactory.create(EchoModule, { logger: false, rawBody: true });
  app.useGlobalFilters(new ProblemFilter());
  await app.listen(0, '127.0.0.1');
  console.log(`PORT=${new URL(await app.getUrl()).port}`);
}
void main();
