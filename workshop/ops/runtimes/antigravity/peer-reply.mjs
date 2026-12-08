// Per-turn return address, never derived from model text. Consume before the
// upstream side effect: a disconnect or ambiguous result must not replay it.
export function peerReplyGrant({policy,mate,caller}){
  if(policy?.permissions!=='codex'||typeof caller!=='string'||caller===mate||caller==='all'||
     !Object.hasOwn(policy.peerReplies??{},mate)||!policy.peerReplies[mate].includes(caller))return null
  let spent=false
  return {target:caller,claim(tool,args){
    if(tool!=='send_to_channel'||args?.target!==caller)return null
    if(typeof args.text!=='string'||!args.text.trim()||args.text.length>3000||
       /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(args.text)||
       Object.keys(args).some(k=>!['target','text'].includes(k)))return 'invalid'
    if(spent)return 'already_attempted'
    spent=true;return true
  }}
}
