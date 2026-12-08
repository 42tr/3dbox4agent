"""Extract bounded collision proxies from the editable hall; Blender --background HALL.blend --python FILE -- OUTPUT."""
import bpy
import json
import hashlib
import sys
from pathlib import Path
import numpy as np

output = Path(sys.argv[sys.argv.index('--')+1]).resolve()
hall_dir = Path(bpy.data.filepath).parent
audit = json.loads((hall_dir/'blender-audit.json').read_text())

def yup(point, offset=True):
    x,y,z = point
    return [round(float(x)+(50 if offset else 0),7), round(float(z),7), round(-float(y)+(50 if offset else 0),7)]

boxes=[]
for collection in ['COL_Shell','COL_Roof','COL_Lighting','COL_Gates']:
    for obj in bpy.data.collections[collection].objects:
        if obj.type!='MESH':continue
        if obj['threebox']['entityId'] in ['panel-seams','roof-corrugation']:continue
        adjacency={v.index:[] for v in obj.data.vertices}
        for edge in obj.data.edges:
            a,b=edge.vertices
            adjacency[a].append(b);adjacency[b].append(a)
        seen=set();component=0
        for index in adjacency:
            if index in seen:continue
            pending=[index];seen.add(index);indices=[]
            while pending:
                n=pending.pop();indices.append(n)
                for other in adjacency[n]:
                    if other not in seen:seen.add(other);pending.append(other)
            if len(indices)!=8:continue
            points=np.array([list(obj.matrix_world@obj.data.vertices[i].co) for i in indices])
            if collection=='COL_Gates':
                gate=next(g for g in audit['gates'] if g['id']==obj['threebox']['entityId'])
                top=gate['centerBlender'][2]+(gate['outerDiameter']/2 if gate['shape']=='circle' else 1.27)
                if points[:,2].mean()<=top+.02:continue
            center=points.mean(axis=0);_,basis=np.linalg.eigh((points-center).T@(points-center))
            half=np.abs((points-center)@basis).max(axis=0)
            boxes.append({'id':obj['threebox']['entityId']+'-'+str(component),'center':yup(center),
                          'axes':[yup(basis[:,i],False) for i in range(3)],'half':np.round(half,7).tolist(),
                          'layer':'roof' if collection=='COL_Roof' else 'structure'})
            component+=1
gates=[]
for g in audit['gates']:
    gates.append({'id':g['id'],'name':('圆环 ' if g['shape']=='circle' else '方框 ')+g['id'][-2:],
                  'shape':g['shape'],'center':yup(g['centerBlender']),'normal':[0,0,-1],
                  'inner':[g['clearDiameter']/2,g['clearDiameter']/2] if g['shape']=='circle' else [g['clearWidth']/2,g['clearWidth']/2],
                  'band':.18 if g['shape']=='circle' else .14,'thickness':.085,
                  'entityId':g['id']})
profile={'format':'3dbox-drone-course-v1','id':'hall-basic-v1','version':1,'name':'室内三环入门',
         'source':{'asset':'drone-training-hall-v1','assetSha256':hashlib.sha256((hall_dir/'drone-training-hall.glb').read_bytes()).hexdigest(),
                   'coordinates':'east-up-south','blenderOffset':[50,0,50]},
         'hall':{'min':[32.55,.04,20.55],'max':[67.45,15.04,80]},'boxes':boxes,'gates':gates,
         'sequence':[g['id'] for g in gates[:3]],'spawn':[50,.31,75],
         'drone':{'radius':.25,'maxSpeed':4,'maxAcceleration':6,'maxYawRate':1.8},
         'timeLimitSeconds':180,'countdownSeconds':3,'takeoffHeight':2.5}
assert len(boxes)<=600
output.parent.mkdir(parents=True,exist_ok=True)
output.write_text(json.dumps(profile,ensure_ascii=False,separators=(',',':'))+'\n')
print(json.dumps({'boxes':len(boxes),'gates':len(gates),'output':str(output)}))
