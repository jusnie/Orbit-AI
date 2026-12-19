import json, urllib.request, sys
fails=0
def t(label,got,want):
    global fails
    ok=str(want) in str(got)
    if not ok: fails+=1
    print(('ok  : ' if ok else 'FAIL: ')+label+' -> '+str(got)[:120])
def chat(B,model,msg,key='sk-orbit-withkey123'):
    body={'model':model,'messages':[{'role':'user','content':msg}]}
    req=urllib.request.Request(B+'/v1/chat/completions',data=json.dumps(body).encode(),
        headers={'authorization':'Bearer '+key,'content-type':'application/json'},method='POST')
    try:
        with urllib.request.urlopen(req) as r: return r.status,json.loads(r.read())
    except urllib.error.HTTPError as e: return e.code,json.loads(e.read() or b'{}')
def get(B,p):
    with urllib.request.urlopen(B+p) as r: return json.loads(r.read())

G1,G2,G3,G4='http://127.0.0.1:8831','http://127.0.0.1:8832','http://127.0.0.1:8833','http://127.0.0.1:8834'

print('--- 413 ITPM rotation ---')
st,j=chat(G1,'orbit/qwen-4-max','hello')
t('qwen 413 -> rotates to gpt-oss',f"{st} {j.get('received')}",'200 openai/gpt-oss-120b')
st,j=chat(G1,'orbit/qwen-4-max','please rate429 this')
t('qwen 429 -> still rotates (regression)',f"{st} {j.get('received')}",'200 openai/gpt-oss-120b')
st,j=chat(G1,'orbit/qwen-4-max','big',key='')
t('no-key still 401 before any upstream',st,401)

print('--- all Groq 413 -> OpenRouter free escape hatch ---')
get('http://127.0.0.1:9932','/_reset'); get('http://127.0.0.1:9933','/_reset')
st,j=chat(G2,'orbit','x'*23000)
t('lands on OpenRouter free model',f"{st} {j.get('received')}",'200 openrouter/free')
t('response keeps alias',j.get('model'),'orbit')
h=get('http://127.0.0.1:9932','/v1/models') # just to confirm alive; hits via body below
t('clamp survived the journey (16384)',j.get('max_tokens'),16384)

print('--- everything fails -> surface last limit ---')
get('http://127.0.0.1:9932','/_reset'); get('http://127.0.0.1:9934','/_reset')
st,j=chat(G3,'orbit','x'*23000)
t('surfaces 429 from final candidate',st,429)
t('error text from OR mock',j.get('error',{}).get('message'),'or rate limited')

print('--- non-lane: 413 passthrough, single attempt ---')
st,j=chat(G4,'orbit/claude-fable-5-2','big input')
t('413 passes through unchanged',st,413)
t('exactly one upstream hit',j.get('hits'),1)

print('--- health ---')
h=get(G2,'/health')
t('chatMaxTokens still 16384',h.get('chatMaxTokens'),16384)
t('models 57',h.get('models'),57)
print('\n'+('ALL ITPM E2E PASSED' if fails==0 else f'{fails} FAILURES'))
sys.exit(1 if fails else 0)
