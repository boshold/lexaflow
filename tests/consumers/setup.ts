import { prepareConsumers } from './helpers/packages.ts'

const evidence = await prepareConsumers()
console.log(JSON.stringify({ node: evidence.node, artifacts: evidence.artifacts.map(({ name, sha256 }) => ({ name, sha256 })), fixtures: evidence.fixtures }, null, 2))
