"""Build self-contained, editable scenes. Run with Blender --background --factory-startup.

blender -b --factory-startup --python scripts/build-blender-scenes.py -- OUTPUT
Then: node scripts/package-blender-scenes.cjs OUTPUT
"""
import bpy
import bmesh
import json
import math
import sys
from pathlib import Path

output = Path(sys.argv[sys.argv.index('--') + 1]).resolve()
output.mkdir(parents=True, exist_ok=True)
audit = []


def build_scene(slug, title, solar=False):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.name = slug
    scene.unit_settings.system = 'METRIC'
    scene.unit_settings.scale_length = 1
    export = bpy.data.collections.new('COL_Export')
    preview = bpy.data.collections.new('COL_Preview')
    reference = bpy.data.collections.new('COL_Reference')
    for col in [export, preview, reference]:
        scene.collection.children.link(col)
    palette = {
        'Ground': '#a7b3a0', 'Road': '#46565d', 'Paint': '#ecdfb9',
        'Concrete': '#c3bba8', 'Steel': '#344954', 'Blue': '#4e7c91',
        'Teal': '#518d80', 'Orange': '#c67c46', 'Glass': '#254a60',
        'Roof': '#82979b', 'Leaf': '#5a8055', 'Wood': '#78634e',
        'Solar': '#234b70', 'Lamp': '#e8c77a',
    }
    materials = {}
    for name, color in palette.items():
        rgb = [int(color[i:i+2], 16) / 255 for i in (1, 3, 5)]
        linear = [v / 12.92 if v <= .04045 else ((v + .055) / 1.055) ** 2.4 for v in rgb]
        mat = bpy.data.materials.new('MAT_' + name)
        mat.diffuse_color = (*linear, 1)
        mat.use_nodes = True
        bsdf = mat.node_tree.nodes.get('Principled BSDF')
        bsdf.inputs['Base Color'].default_value = (*linear, 1)
        bsdf.inputs['Roughness'].default_value = .76
        bsdf.inputs['Metallic'].default_value = .12 if name in ['Steel', 'Solar'] else 0
        materials[name] = mat
    roots = []

    def move(obj, col):
        for old in list(obj.users_collection):
            old.objects.unlink(obj)
        col.objects.link(obj)

    def root(ident, name, kind, x=50, z=50, config=None):
        obj = bpy.data.objects.new('ROOT_' + ident, None)
        export.objects.link(obj)
        obj.location = (x - 50, 50 - z, 0)
        obj['threebox'] = {'version': 1, 'entityId': ident, 'name': name, 'kind': kind,
                           'config': config or {}}
        roots.append(obj)
        return obj

    def finish(obj, parent, color):
        move(obj, export)
        obj.parent = parent
        obj.data.materials.append(materials[color])
        bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
        return obj

    def box(parent, x, z, h, w, d, height, color):
        bpy.ops.mesh.primitive_cube_add(size=1)
        obj = bpy.context.object
        obj.location = (x, -z, h)
        obj.scale = (w, d, height)
        return finish(obj, parent, color)

    def cylinder(parent, x, z, h, radius, height, color, wheels=False):
        bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=radius, depth=height)
        obj = bpy.context.object
        obj.location = (x, -z, h)
        if wheels:
            obj.rotation_euler.x = math.pi / 2
        return finish(obj, parent, color)

    ground = root('ground', '场地与道路', 'group')
    # All semantic roots stand at zero. No buried slab shifts GLB auto-placement.
    box(ground, 0, 0, .01, 100, 100, .02, 'Ground')
    # Partition the crossing rather than stacking two coplanar road slabs.
    for x, z, w, d in [(0, 0, 12, 92), (-26, 0, 40, 12), (26, 0, 40, 12),
                       (-25, -9.5, 7, 7), (25, 9.5, 7, 7)]:
        box(ground, x, z, .045, w, d, .03, 'Road')
    for n in range(-40, 45, 8):
        if n == 0:
            continue
        box(ground, 0, n, .075, .16, 3.8, .01, 'Paint')
        box(ground, n, 0, .075, 3.8, .16, .01, 'Paint')
    for n in range(8):
        box(ground, -5 + n * 1.4, 39, .08, .7, 6, .01, 'Paint')
    for x, z in [(-25, -25), (25, -26), (-25, 25), (25, 25)]:
        box(ground, x, z, .09, 28, 24, .08, 'Concrete')

    def building(ident, label, x, z, w, d, h, color):
        r = root(ident, label, 'obstacle', x, z)
        box(r, 0, 0, h/2, w, d, h, color)
        box(r, 0, 0, h+.16, w+.4, d+.4, .32, 'Roof')
        box(r, 0, 0, h+.4, w-.7, d-.7, .18, 'Steel')
        for v in [-w*.3, 0, w*.3]:
            box(r, v, d/2+.04, h*.65, w*.2, .08, h*.2, 'Glass')
        box(r, 0, d/2+.08, 1.7, w*.28, .16, 3.4, 'Steel')
        for offset in [-w*.28, w*.28]:
            box(r, offset, 0, h+.9, 2.6, 3.6, .8, 'Concrete')
        return r

    building('warehouse', '备件仓库', 25, 25, 24, 20, 7, 'Blue')
    building('office', '运维调度中心', 75, 24, 22, 16, 9, 'Concrete')
    if not solar:
        building('workshop', '维修车间', 75, 76, 23, 18, 8, 'Teal')
        building('storage', '物流中转库', 25, 76, 21, 16, 6, 'Blue')
    else:
        for row in range(3):
            for col in range(4):
                r = root('solar-%d-%d' % (row, col), '光伏阵列 %d-%d' % (row+1, col+1),
                         'obstacle', 65+col*7, 67+row*8)
                box(r, 0, 0, .9, .4, 2.8, 1.8, 'Steel')
                box(r, 0, 0, 2.05, 5.7, 5.2, .18, 'Solar')
                for line in [-1.8, 0, 1.8]:
                    box(r, line, 0, 2.155, .045, 5.1, .025, 'Roof')
        building('battery', '储能与逆变站', 25, 76, 20, 16, 4.8, 'Teal')
    power = root('power', '待维修供能设施', 'obstacle', 75, 47)
    box(power, 0, 0, 1.5, 6, 5, 3, 'Steel')
    for x in [-1.6, 0, 1.6]:
        cylinder(power, x, 0, 3.5, .55, 1, 'Roof')
    box(power, 0, 2.55, 1.7, 3.6, .12, 1.4, 'Orange')

    furniture = root('furniture', '绿化与道路设施', 'group')
    for index, (x, z) in enumerate([(-40, -12), (-40, 12), (-13, -40), (13, -40),
                                    (-13, 35), (13, 35), (40, -12), (40, 12)]):
        cylinder(furniture, x, z, 1.5, .28, 3, 'Wood')
        bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1, radius=2.1)
        tree = bpy.context.object
        tree.location = (x, -z, 4.2)
        tree.scale = (1, 1, 1.25)
        finish(tree, furniture, 'Leaf')
        cylinder(furniture, x+2.8, z, 2.6, .085, 5.2, 'Steel')
        box(furniture, x+2.4, z, 5.2, 1, .38, .15, 'Lamp')
    for x in [-44, 44]:
        for z in range(-40, 45, 8):
            box(furniture, x, z, .55, .3, 6, 1.1, 'Steel')
    for x in [-35, -29, -23]:
        r = root('cargo-' + str(abs(x)), '仓库货箱 ' + str(abs(x)), 'obstacle', x+50, 38)
        box(r, 0, 0, 1.15, 3.6, 2.8, 2.3, 'Orange')
        box(r, 0, 0, 2.38, 3.7, 2.9, .16, 'Roof')

    for ident, label, x, z, role, caps, color in [
        ('scout', '巡检车', 45, 33, 'scout', ['inspect', 'confirm'], 'Orange'),
        ('carrier', '备件运输车', 31, 48, 'carrier', ['deliver'], 'Blue'),
        ('robot', '维修机器人', 58, 63, 'robot', ['repair'], 'Teal')]:
        r = root(ident, label, 'agent', x, z,
                 {'role': role, 'label': label, 'capabilities': caps, 'speed': 2.8, 'mobility': 'ground'})
        box(r, 0, 0, .65, 2.8, 1.6, .65, color)
        box(r, .65, 0, 1.25, 1.1, 1.4, .65, 'Concrete')
        box(r, 1.22, 0, 1.3, .08, 1.1, .42, 'Glass')
        for xw in [-.85, .85]:
            for zw in [-.83, .83]:
                cylinder(r, xw, zw, .4, .4, .2, 'Steel', wheels=True)
        if ident == 'carrier':
            box(r, -.7, 0, 1.3, .9, 1.05, .65, 'Orange')
        elif ident == 'scout':
            cylinder(r, .3, 0, 1.92, .09, .7, 'Steel')
            box(r, .3, 0, 2.35, .55, .5, .25, 'Glass')
        else:
            box(r, -.75, 0, 1.55, .3, .4, 1.3, 'Steel')
            box(r, -.25, 0, 2.1, 1.1, .3, .24, 'Orange')

    root('warehouse-point', '备件领取点', 'warehouse', 25, 44)
    root('repair-point', '设备维修点', 'site', 75, 56)
    root('inspection-point', '巡检观察点', 'waypoint', 70, 57)
    bpy.context.view_layer.update()

    # One mesh per semantic object, shared palette; no repeated subtree drawing.
    for parent in roots:
        meshes = [o for o in parent.children if o.type == 'MESH']
        if not meshes:
            continue
        bpy.ops.object.select_all(action='DESELECT')
        for obj in meshes:
            obj.select_set(True)
        bpy.context.view_layer.objects.active = meshes[0]
        bpy.ops.object.join()
        obj = bpy.context.object
        ident = parent['threebox']['entityId']
        obj.name = 'SM_' + ident.replace('-', '_')
        obj.data.name = obj.name + '_Mesh'
        obj['threebox'] = {'version': 1, 'entityId': ident+'-mesh', 'kind': 'decoration'}
        mesh = bmesh.new()
        mesh.from_mesh(obj.data)
        assert all(v.link_edges for v in mesh.verts), obj.name
        assert all(e.is_manifold for e in mesh.edges), obj.name
        bmesh.ops.recalc_face_normals(mesh, faces=list(mesh.faces))
        mesh.to_mesh(obj.data)
        mesh.free()
        assert all(abs(s-1) < 1e-6 for s in obj.scale)
    triangles = 0
    for obj in export.objects:
        if obj.type == 'MESH':
            obj.data.calc_loop_triangles()
            triangles += len(obj.data.loop_triangles)
    assert triangles < 30000 and len(export.objects) < 300
    assert len(bpy.data.materials) <= 16
    # Explicit 1.8 m reference, excluded from both export and beauty renders.
    bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, .9))
    human = bpy.context.object
    human.name = 'REF_1_8m_Scale'
    human.scale = (.45, .3, 1.8)
    human.hide_render = human.hide_viewport = True
    move(human, reference)
    bpy.ops.object.select_all(action='DESELECT')
    for obj in export.objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = roots[0]
    bpy.ops.export_scene.gltf(filepath=str(output / (slug+'.glb')), export_format='GLB',
                              use_selection=True, export_yup=True, export_apply=True,
                              export_extras=True, export_animations=False,
                              export_cameras=False, export_lights=False,
                              export_skins=False, export_morph=False)
    bpy.ops.object.camera_add(location=(95, -120, 110))
    camera = bpy.context.object
    camera.name = 'CAM_Overview'
    camera.rotation_euler = (-camera.location).to_track_quat('-Z', 'Y').to_euler()
    camera.data.type = 'ORTHO'
    camera.data.ortho_scale = 145
    move(camera, preview)
    scene.camera = camera
    world = bpy.data.worlds.new('World_Studio')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs[0].default_value = (.55, .64, .72, 1)
    world.node_tree.nodes['Background'].inputs[1].default_value = .7
    scene.world = world
    for name, loc, power, size in [('Key', (5, -35, 70), 160000, 45), ('Fill', (-40, 20, 50), 90000, 40)]:
        light = bpy.data.lights.new('LGT_'+name, 'AREA')
        light.energy, light.shape, light.size = power, 'DISK', size
        obj = bpy.data.objects.new('LGT_'+name, light)
        preview.objects.link(obj)
        obj.location = loc
        obj.rotation_euler = (-obj.location).to_track_quat('-Z', 'Y').to_euler()
    scene.render.engine = 'CYCLES'
    scene.cycles.samples = 16
    scene.cycles.use_denoising = True
    scene.render.resolution_x = 1400
    scene.render.resolution_y = 1100
    scene.render.resolution_percentage = 100
    scene.view_settings.view_transform = 'AgX'
    scene.render.image_settings.file_format = 'PNG'
    scene.render.filepath = str(output / (slug+'-preview.png'))
    bpy.ops.wm.save_as_mainfile(filepath=str(output / (slug+'.blend')))
    bpy.ops.render.render(write_still=True)
    audit.append({'id': slug, 'name': title, 'triangles': triangles,
                  'nodes': len(export.objects), 'materials': len(materials),
                  'textures': 0, 'unit': 'meter', 'blenderVersion': bpy.app.version_string,
                  'closedMeshComponents': True, 'scaleApplied': True})


build_scene('warehouse-service-campus', '仓储维修园区')
build_scene('solar-maintenance-yard', '光伏运维场', solar=True)
(output / 'blender-audit.json').write_text(json.dumps(audit, ensure_ascii=False, indent=2)+'\n')
