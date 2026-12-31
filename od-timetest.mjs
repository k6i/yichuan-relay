import { openSealedText, secretFromPlaintext } from './relay/crypto.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const key = process.env.YIC_KEY
const sealed = process.env.TEST_PAYLOAD
if (typeof key !== 'string' || key.length === 0 || typeof sealed !== 'string' || sealed.length === 0) {
  throw new Error('missing YIC_KEY or TEST_PAYLOAD')
}

const token = secretFromPlaintext(openSealedText(key, sealed))
const root = 'https://graph.microsoft.com/v1.0/me/drive/special/approot'

console.log('YIC_TIMETEST_STARTED ' + Date.now())
for (let index = 1; index <= 10; index += 1) {
  if (index > 1) await sleep(2000 + Math.floor(Math.random() * 4000))
  const writtenAt = Date.now()
  const response = await fetch(`${root}:/timetest${index}.txt:/content`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'text/plain; charset=utf-8'
    },
    body: `${writtenAt}\n`
  })
  if (!response.ok) {
    throw new Error(`upload timetest${index}.txt failed: HTTP ${response.status}`)
  }
  console.log(`YIC_TIMETEST ${index} ${writtenAt} uploadedAt=${Date.now()}`)
}
console.log('YIC_TIMETEST_DONE ' + Date.now())
