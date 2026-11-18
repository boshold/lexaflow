import { prepareConsumers } from './helpers/packages.ts'

const evidence = await prepareConsumers()
console.log(JSON.stringify({ node: evidence.node, artifacts: evidence.artifacts.map(({ name, sha256 }) => ({ name, sha256 })), fixtures: evidence.fixtures, native: { sdkName: evidence.native.sdkName, sdkVersion: evidence.native.sdkVersion, sdkEntryHash: evidence.native.sdkEntryHash, companionHash: evidence.native.companionHash } }, null, 2))
