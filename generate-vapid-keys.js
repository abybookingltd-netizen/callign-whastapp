// Run this once to generate your VAPID keys:
//   node generate-vapid-keys.js
//
// Then copy the output into your .env file.

const webpush = require('web-push');
const keys = webpush.generateVAPIDKeys();

console.log('\nCopy these into your .env file:\n');
console.log(`VAPID_PUBLIC_KEY=${keys.publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${keys.privateKey}`);
console.log(`VAPID_EMAIL=mailto:admin@example.com`);
console.log('');
