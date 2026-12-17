// The suite, as one explicit entry point.
//
// `node --test` alone is version-dependent: Node 20 has no glob support for
// positional arguments, and Node 24 no longer accepts a directory there. An
// index that imports every file works on both, and keeps `npm test` identical
// on a developer machine and on CI.
import './relay-harness.test.mjs'
import './relay-server.test.mjs'
import './transport.test.mjs'
import './projection.test.mjs'
import './resume-contract.test.mjs'
import './settings.test.mjs'
import './host.test.mjs'
import './package.test.mjs'
import './bridge.test.mjs'
import './locales.test.mjs'
import './enroll.test.mjs'
