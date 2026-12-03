"""Reference-inspired hall: Blender -b --factory-startup --python FILE -- OUTPUT.

Editable meter-scale geometry, embedded PBR maps, full and cutaway GLBs.
The green gates and safety nets are presentation geometry, not World colliders.
"""
import bpy
import bmesh
import json
import math
import sys
from pathlib import Path
from mathutils import Vector
import numpy as np

out = Path(sys.argv[sys.argv.index('--') + 1]).resolve()
out.mkdir(parents=True, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.name = 'Indoor_Drone_Training_Hall'
scene.unit_settings.system = 'METRIC'
scene.unit_settings.scale_length = 1
scene.render.engine = 'CYCLES'
scene.cycles.samples = 32
scene.cycles.use_denoising = True
scene.render.resolution_x = 1600
scene.render.resolution_y = 900
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.view_settings.view_transform = 'AgX'
scene.view_settings.look = 'AgX - Medium High Contrast'
scene.view_settings.exposure = -.2

collections = {}
for name in ['Shell', 'Roof', 'Nets', 'Gates', 'Lighting', 'Cameras', 'Reference']:
    col = bpy.data.collections.new('COL_' + name)
    scene.collection.children.link(col)
    collections[name] = col


def move(obj, col):
    for previous in list(obj.users_collection):
        previous.objects.unlink(obj)
    collections[col].objects.link(obj)


def linear(hex_color):
    v = [int(hex_color[i:i+2], 16)/255 for i in (1, 3, 5)]
    return [x/12.92 if x <= .04045 else ((x+.055)/1.055)**2.4 for x in v]


def material(name, color, roughness=.65, metallic=0):
    mat = bpy.data.materials.new('MAT_' + name)
    mat.use_nodes = True
    rgba = (*linear(color), 1)
    mat.diffuse_color = rgba
    bsdf = mat.node_tree.nodes.get('Principled BSDF')
    bsdf.inputs['Base Color'].default_value = rgba
    bsdf.inputs['Roughness'].default_value = roughness
    bsdf.inputs['Metallic'].default_value = metallic
    return mat


steel = material('Painted_Steel', '#292e31', .48, .25)
roof = material('Galvanized_Roof', '#626566', .66, .32)
roof_alt = material('Roof_Ribs', '#585b5c', .63, .28)
wall = material('Wall_Panels', '#858785', .78)
seam = material('Panel_Seams', '#6c6e6c', .8)
floor_mat = material('Concrete_Floor', '#b5b6b0', .66)
net_mat = material('Pale_Safety_Net', '#bec4bf', .76, .08)
green = material('Green_Gates', '#5e8e25', .42, .08)
housing = material('Fixture_Housing', '#202426', .48, .25)

# Self-contained tiled concrete maps, generated from seeded noise without assets.
rng = np.random.default_rng(20261203)
n = 512
def noise_grid(side):
    coarse = rng.random((side, side), dtype=np.float32)
    positions = np.linspace(0, side-1, n)
    expanded = np.array([np.interp(positions, np.arange(side), row) for row in coarse])
    return np.array([np.interp(positions, np.arange(side), column) for column in expanded.T]).T
noise = .52*noise_grid(13)+.27*noise_grid(43)+.13*noise_grid(117)+.08*rng.random((n, n))
pixels = np.ones((n, n, 4), dtype=np.float32)
for channel, base in enumerate([.70, .705, .69]):
    pixels[:, :, channel] = base + (noise-.5)*.09
image = bpy.data.images.new('T_Concrete_BaseColor', width=n, height=n)
image.pixels.foreach_set(pixels.ravel())
image.filepath_raw = str(out/'concrete-basecolor.png')
image.file_format = 'PNG'
image.save()
image.pack()
tex = floor_mat.node_tree.nodes.new('ShaderNodeTexImage')
tex.image = image
floor_mat.node_tree.links.new(tex.outputs['Color'], floor_mat.node_tree.nodes['Principled BSDF'].inputs['Base Color'])


class Mesh:
    def __init__(self):
        self.v, self.f = [], []

    def prism(self, vertices):
        start = len(self.v)
        self.v.extend([tuple(v) for v in vertices])
        self.f.extend([tuple(start+i for i in face) for face in
                       [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4),
                        (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)]])

    def box(self, center, size):
        x, y, z = center
        w, d, h = [s/2 for s in size]
        self.prism([(x-w,y-d,z-h),(x+w,y-d,z-h),(x+w,y+d,z-h),(x-w,y+d,z-h),
                    (x-w,y-d,z+h),(x+w,y-d,z+h),(x+w,y+d,z+h),(x-w,y+d,z+h)])

    def beam(self, start, end, width, depth=None):
        a, b = Vector(start), Vector(end)
        direction = (b-a).normalized()
        guide = Vector((0,0,1)) if abs(direction.z) < .95 else Vector((1,0,0))
        u = direction.cross(guide).normalized()*width/2
        v = direction.cross(u).normalized()*(depth or width)/2
        self.prism([a-u-v, a+u-v, a+u+v, a-u+v,
                    b-u-v, b+u-v, b+u+v, b-u+v])

    def wire(self, start, end, radius, sides=5):
        a, b = Vector(start), Vector(end)
        if (b-a).length < .001:
            return
        axis = (b-a).normalized()
        guide = Vector((0,0,1)) if abs(axis.z)<.95 else Vector((1,0,0))
        u = axis.cross(guide).normalized()*radius
        v = axis.cross(u).normalized()*radius
        index = len(self.v)
        for origin in [a, b]:
            self.v.extend([tuple(origin+u*math.cos(i*math.tau/sides)+v*math.sin(i*math.tau/sides)) for i in range(sides)])
        self.f.append(tuple(index+i for i in reversed(range(sides))))
        self.f.append(tuple(index+sides+i for i in range(sides)))
        for i in range(sides):
            j = (i+1)%sides
            self.f.append((index+i, index+j, index+sides+j, index+sides+i))

    def ring(self, center, radius, band=.12, thickness=.085, steps=96):
        x, y, z = center
        index = len(self.v)
        for yy, rr in [(y-thickness/2,radius), (y+thickness/2,radius),
                       (y+thickness/2,radius-band), (y-thickness/2,radius-band)]:
            self.v.extend([(x+rr*math.cos(i*math.tau/steps), yy, z+rr*math.sin(i*math.tau/steps)) for i in range(steps)])
        for level in range(4):
            next_level = (level+1)%4
            for i in range(steps):
                j = (i+1)%steps
                self.f.append((index+level*steps+i,index+level*steps+j,
                               index+next_level*steps+j,index+next_level*steps+i))

    def create(self, ident, mat, collection, label=None, smooth=False):
        data = bpy.data.meshes.new('SM_' + ident + '_Mesh')
        data.from_pydata(self.v, [], self.f)
        data.update()
        bm = bmesh.new()
        bm.from_mesh(data)
        assert all(v.link_edges for v in bm.verts), ident
        assert all(e.is_manifold for e in bm.edges), ident
        bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
        bm.to_mesh(data)
        bm.free()
        obj = bpy.data.objects.new('SM_' + ident, data)
        collections[collection].objects.link(obj)
        obj.data.materials.append(mat)
        for polygon in data.polygons:
            polygon.use_smooth = smooth
        obj['threebox'] = {'version':1, 'entityId':ident.lower().replace('_','-'),
                           'kind':'decoration', 'name':label or ident}
        # Meter based UVs; concrete intentionally repeats, not a lightmap atlas.
        uv = data.uv_layers.new(name='UVMap')
        for polygon in data.polygons:
            for loop_index in polygon.loop_indices:
                point = data.vertices[data.loops[loop_index].vertex_index].co
                uv.data[loop_index].uv = (point.x/10, point.y/10)
        return obj


def create_box(ident, center, size, mat, col='Shell', label=None):
    batch = Mesh()
    batch.box(center, size)
    return batch.create(ident, mat, col, label)


# Camera and target are established before detail geometry.
target = bpy.data.objects.new('EMPTY_CamTarget_Reference', None)
collections['Cameras'].objects.link(target)
target.location = (0, 15, 1.8)
camera_data = bpy.data.cameras.new('CAM_Reference')
camera = bpy.data.objects.new('CAM_Reference', camera_data)
collections['Cameras'].objects.link(camera)
camera.location = (0, -28.5, 1.8)
camera.rotation_euler = (target.location-camera.location).to_track_quat('-Z','Y').to_euler()
camera_data.lens = 19
camera_data.shift_y = .16
camera_data.clip_end = 200
scene.camera = camera

create_box('Floor', (0,0,.02), (36.8,60.8,.04), floor_mat, label='混凝土地坪')
create_box('Wall_Left', (-18.2,0,7.5), (.3,60.8,15), wall, label='左侧围护墙')
create_box('Wall_Right', (18.2,0,7.5), (.3,60.8,15), wall, label='右侧围护墙')
create_box('Wall_Back', (0,30.2,7.5), (36.7,.3,15), wall, label='后侧围护墙')
create_box('Roof_Panels', (0,0,15.08), (36.8,60.8,.08), roof, 'Roof', '金属屋面（可隐藏）')


def area(name, position, target, power, size, size_y=None):
    data = bpy.data.lights.new('LGT_'+name, 'AREA')
    data.energy = power
    data.color = (.91,.96,1)
    data.shape = 'RECTANGLE'
    data.size, data.size_y = size, size_y or size
    obj = bpy.data.objects.new('LGT_'+name, data)
    collections['Lighting'].objects.link(obj)
    obj.location = position
    obj.rotation_euler = (Vector(target)-obj.location).to_track_quat('-Z','Y').to_euler()
    return obj


world = bpy.data.worlds.new('World_Industrial_Interior')
world.use_nodes = True
world.node_tree.nodes['Background'].inputs[0].default_value = (.58,.63,.68,1)
world.node_tree.nodes['Background'].inputs[1].default_value = .35
scene.world = world
area('Front_Fill', (0,-29,8), (0,12,4), 2500, 20, 9)
area('Roof_Bounce', (0,0,8), (0,0,15), 1100, 28, 38)
for row, y in enumerate([-23,-11,1,13,25]):
    for column, x in enumerate([-11,0,11]):
        area('Panel_%02d_%02d'%(row,column), (x,y,13.05), (x,y,0), 800, 3.8, .35)

# Low sample blockout verifies camera framing before wires and truss details.
scene.cycles.samples = 8
scene.render.resolution_percentage = 60
scene.render.filepath = str(out/'blockout.png')
bpy.ops.render.render(write_still=True)
scene.cycles.samples = 32
scene.render.resolution_percentage = 100

# Panel seams, substantial pilasters and restrained floor expansion joints.
walls = Mesh()
pillars = Mesh()
for z in [1.5,3,4.5,6,7.5,9,10.5,12,13.5]:
    for side in [-1,1]:
        walls.box((side*18.035,0,z), (.035,60,.025))
    walls.box((0,30.035,z), (36,.035,.025))
for y in [-27,-15,-3,9,21,29]:
    for side in [-1,1]:
        pillars.box((side*17.94,y,7.4), (.48,.6,14.8))
walls.create('Panel_Seams', seam, 'Shell', '墙面板缝')
pillars.create('Wall_Pilasters', wall, 'Shell', '墙侧结构柱')

# Dark open-web trusses; each structural bay stays independently editable.
for row, y in enumerate(range(-27,28,6)):
    structure = Mesh()
    structure.beam((-18,y,13.2),(18,y,13.2),.24,.2)
    structure.beam((-18,y,14.84),(18,y,14.84),.2,.18)
    for index in range(12):
        x = -18+index*3
        structure.beam((x,y,13.3),(x,y,14.8),.115)
        structure.beam((x,y,13.3 if index%2==0 else 14.8),
                       (x+3,y,14.8 if index%2==0 else 13.3),.125)
    structure.beam((18,y,13.3),(18,y,14.8),.115)
    structure.create('Truss_%02d'%row, steel, 'Roof', '钢屋架 %02d'%(row+1))
grid = Mesh()
for i in range(21):
    x = -18+i*1.8
    grid.beam((x,-30,14.95),(x,30,14.95),.12,.15)
for y in range(-30,31,3):
    grid.beam((-18,y,14.8),(18,y,14.8),.13,.14)
for y in range(-27,27,6):
    for x in range(-18,18,3):
        grid.beam((x,y,14.65),(x+3,y+6,14.65),.11)
grid.create('Roof_Purlins', steel, 'Roof', '屋面纵横檩条')
ribs = Mesh()
for i in range(91):
    ribs.box((-18+i*.4,0,15.005), (.045,60,.035))
ribs.create('Roof_Corrugation', roof_alt, 'Roof', '屋面压型细肋')

# Real 3D diamond wires, clipped at panel boundaries. No alpha transparency.
def net_panel(ident, length, height, point, label):
    batch = Mesh()
    spacing = .14
    for slope in [-1,1]:
        for index in range(math.floor(-length/spacing)-1, math.ceil((height+length)/spacing)+1):
            intercept = index*spacing
            start = max(0, -intercept) if slope==1 else max(0, intercept-height)
            end = min(length, height-intercept) if slope==1 else min(length, intercept)
            if end-start > .001:
                batch.wire(point(start,slope*start+intercept),point(end,slope*end+intercept),.008)
    batch.create(ident, net_mat, 'Nets', label, smooth=True)


for side in [-1,1]:
    net_panel('Net_Left' if side<0 else 'Net_Right',60,14.7,
              lambda t,z,s=side:(s*17.45,t-30,z+.08), '左侧菱形围网' if side<0 else '右侧菱形围网')
net_panel('Net_Back',34.9,14.7,lambda t,z:(t-17.45,29.45,z+.08),'后侧菱形围网')
edges = Mesh()
for side in [-1,1]:
    for h in [.08,14.78]:
        edges.wire((side*17.45,-30,h),(side*17.45,29.45,h),.025,8)
for h in [.08,14.78]:
    edges.wire((-17.45,29.45,h),(17.45,29.45,h),.025,8)
edges.create('Net_Edge_Cables', steel, 'Nets', '围网边缘张拉索', smooth=True)

# Hollow green rings are flat metal bands, not solid disks or torus placeholders.
gates = []
for i, (x,y,z,radius) in enumerate([(5.1,-9.5,6.9,1.45),(4.8,-3,6.1,1.35),
                                    (4.6,3,7,1.3),(4.3,9,7.2,1.28),(4,15,7.7,1.22)]):
    batch = Mesh()
    batch.ring((x,y,z),radius,.18,.085)
    batch.beam((x,y,z+radius),(x,y,14.7),.055)
    batch.box((x,y,14.74),(1,.14,.09))
    batch.create('Circle_Gate_%02d'%(i+1),green,'Gates','悬吊圆环 %02d'%(i+1))
    gates.append({'id':'circle-gate-%02d'%(i+1),'shape':'circle','centerBlender':[x,y,z],'outerDiameter':radius*2,'clearDiameter':2*(radius-.18)})
for i, (x,y,z) in enumerate([(-13,23,7),(-7,23,7),(0,23,7),(7,23,7),(13,23,7),(-7,27,7.2),(0,27,7.2),(7,27,7.2)]):
    batch = Mesh()
    half, band = 1.2, .14
    for sign in [-1,1]:
        batch.box((x+sign*half,y,z),(band,.085,2*half+band))
        batch.box((x,y,z+sign*half),(2*half-band,.085,band))
    batch.beam((x,y,z+half),(x,y,14.7),.05)
    batch.box((x,y,14.74),(.85,.14,.085))
    batch.create('Square_Gate_%02d'%(i+1),green,'Gates','悬吊方框 %02d'%(i+1))
    gates.append({'id':'square-gate-%02d'%(i+1),'shape':'square','centerBlender':[x,y,z],'clearWidth':2*half-band})

for row, y in enumerate([-23,-11,1,13,25]):
    for col, x in enumerate([-11,0,11]):
        ident = '%02d_%02d'%(row,col)
        fixture = Mesh()
        fixture.box((x,y,13.31),(4.1,.38,.16))
        for xx in [x-1.6,x+1.6]:
            fixture.beam((xx,y,13.39),(xx,y,13.6),.025)
        fixture.create('Light_Housing_'+ident,housing,'Lighting','线性灯具 '+ident)
        diffuser = material('LED_'+ident,'#edf3f2',.3)
        bsdf = diffuser.node_tree.nodes['Principled BSDF']
        bsdf.inputs['Emission Color'].default_value = (.91,.96,1,1)
        bsdf.inputs['Emission Strength'].default_value = 4
        create_box('Light_Diffuser_'+ident,(x,y,13.22),(3.9,.31,.025),diffuser,'Lighting','LED 灯面 '+ident)

wall_light = material('Wall_Light_Cases','#e0e2e0',.5)
for side in [-1,1]:
    for index,y in enumerate([-5,18]):
        create_box('Wall_Light_%s_%02d'%('L' if side<0 else 'R',index),
                   (side*17.88,y,2.7),(.32,.85,1.3),wall_light,'Lighting','墙侧灯箱')

# Human height reference is isolated and excluded from exports/renders.
create_box('Scale_1_8m',(0,-27,.9),(.4,.3,1.8),green,'Reference','1.8 米尺寸参考').hide_render = True
for obj in collections['Reference'].objects:
    obj.hide_viewport = True

export_objects = [o for name in ['Shell','Roof','Nets','Gates','Lighting'] for o in collections[name].objects if o.type=='MESH']
triangles = 0
for obj in export_objects:
    obj.data.calc_loop_triangles()
    triangles += len(obj.data.loop_triangles)
    assert obj.name.startswith('SM_') and all(abs(v-1)<1e-8 for v in obj.scale)
assert triangles<=160000 and len(export_objects)<300 and len(bpy.data.materials)<=32


def export_glb(filename, objects):
    bpy.ops.object.select_all(action='DESELECT')
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    bpy.ops.export_scene.gltf(filepath=str(out/filename),export_format='GLB',use_selection=True,
                              export_yup=True,export_extras=True,export_apply=True,
                              export_animations=False,export_cameras=False,export_lights=False,
                              export_skins=False,export_morph=False)


export_glb('drone-training-hall.glb',export_objects)
cutaway = [o for o in export_objects if o not in list(collections['Roof'].objects)]
export_glb('drone-training-hall-cutaway.glb',cutaway)
scene.render.filepath = str(out/'reference-view.png')
bpy.ops.wm.save_as_mainfile(filepath=str(out/'drone-training-hall.blend'))
bpy.ops.render.render(write_still=True)

# A genuine orthographic layout view; preserve full hall and reference camera in .blend.
for obj in collections['Roof'].objects:
    obj.hide_render = True
camera.location = (45,-55,65)
camera.rotation_euler = (Vector((0,0,3))-camera.location).to_track_quat('-Z','Y').to_euler()
camera.data.type = 'ORTHO'
camera.data.shift_y = 0
camera.data.ortho_scale = 105
scene.render.filepath = str(out/'cutaway-overview.png')
bpy.ops.render.render(write_still=True)
(out/'blender-audit.json').write_text(json.dumps({'blenderVersion':bpy.app.version_string,
    'triangles':triangles,'meshNodes':len(export_objects),'cutawayNodes':len(cutaway),
    'materials':len(bpy.data.materials),'textures':1,'estimatedHallSizeMeters':[36,60,15],
    'referenceCamera':{'position':[0,-28.5,1.8],'target':[0,15,1.8],'lensMm':19,'shiftY':.16},
    'geometryChecks':{'closedComponents':True,'appliedScale':True,'normalsRecalculated':True},
    'gates':gates},ensure_ascii=False,indent=2)+'\n')
