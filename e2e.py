import json, urllib.request, sys
fails=0
def t(l,g,w):
    global fails
    ok=str(w) in str(g)
    if not ok: fails+=1
    print(('ok  : ' if ok else 'FAIL: ')+l+' -> '+str(g)[:120])
def raw(B,obj,key='sk-orbit-withkey123'):
    req=urllib.request.Request(B+'/v1/chat/completions',data=json.dumps(obj).encode(),
        headers={'authorization':'Bearer '+key,'content-type':'application/json'},method='POST')
    try:
        with urllib.request.urlopen(req) as r: return r.status,json.loads(r.read())
    except urllib.error.HTTPError as e: return e.code,json.loads(e.read() or b'{}')
def get(B,p):
    with urllib.request.urlopen(B+p) as r: return json.loads(r.read())
def chat(B,m,msg,**kw): return raw(B,{'model':m,'messages':[{'role':'user','content':msg}],**kw})

G1,G2='http://127.0.0.1:8841','http://127.0.0.1:8842'

print('--- 400 max_tokens cap -> parse & retry same model ---')
st,j=chat(G1,'tiny/model-4k','hello')   # passthrough model id -> tiny
t('first 400 (16384>4096) retried with 4096',f"{st} {j.get('received')} {j.get('max_tokens')}",'200 tiny/model-4k 4096')

print('--- rotation then cap fix on later candidate ---')
st,j=chat(G1,'qwen/qwen3.8-27b','big413 then tiny')
t('qwen 413 -> tiny model, cap applied',f"{st} {j.get('received')} {j.get('max_tokens')}",'200 tiny/model-4k 4096')

print('--- genuine 400 surfaces immediately (no retry loop) ---')
st,j=chat(G1,'bad/validation','x')
t('validation 400 surfaced',st,400)
t('message intact',j.get('error',{}).get('message'),'prompt')

print('--- non-lane: cap fix works on provider directly too ---')
st,j=chat(G2,'tiny/model-4k','hello')
t('lane-off 400-cap adaptive',f"{st} {j.get('max_tokens')}",'200 4096')

print('--- health: escape hatch visible ---')
h=get(G1,'/health')
t('chatFree lists free candidates',str(h.get('chatFree')),'free')
t('chatMaxTokens 16384',h.get('chatMaxTokens'),16384)
t('models 57',h.get('models'),57)
print('\n'+('ALL CAP E2E PASSED' if fails==0 else f'{fails} FAILURES'))
sys.exit(1 if fails else 0)
