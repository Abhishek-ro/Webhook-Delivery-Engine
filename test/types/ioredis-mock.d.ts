// ioredis-mock ships no types and there's no @types/ioredis-mock package.
// It's only ever used for a couple of plain commands in
// test/unit/breaker.state.test.ts (INCR/EXPIRE/EXISTS/GET/SET/DEL) — not
// worth hand-rolling a real declaration for. Untyped is fine here; the
// thing under test is circuitBreaker.ts's logic, not this mock's shape.
declare module 'ioredis-mock';
