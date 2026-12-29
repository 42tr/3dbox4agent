// Read-only renderer. Geometry here illustrates the four recorded shelf
// footprints. Only the World snapshots supply rover positions.
import * as THREE from 'three';
import {RoundedBoxGeometry} from 'three/addons/geometries/RoundedBoxGeometry.js';
import {createDeviceModels} from '../../packages/console/src/device-models.mjs';
import {racks, runs} from './replays.json';

const colors = [0x2862fa, 0xf46123];
const routes = [0x3575ff, 0xff702f];
const targets = runs[0].work.map((steps, i) => {
  const offset = i === 0 ? 0 : 2;
  return runs[0].positions[steps[0]].slice(offset, offset + 2);
});

function warehouse(scene) {
  // One instanced batch for the entire static picking area.
  const parts = [];
  function box(color, x, y, z, width, height, depth, angle = 0) {
    const transform = new THREE.Matrix4().makeRotationY(angle);
    transform.scale(new THREE.Vector3(width, height, depth)).setPosition(x, y, z);
    parts.push({color, transform});
  }
  const steel = 0x43536a, pale = 0xe1e9ef, rail = 0xf6a431;
  const slab = new THREE.Mesh(new RoundedBoxGeometry(44, 1.15, 33, 3, .33),
    new THREE.MeshStandardMaterial({color: 0xd4dee4}));
  slab.position.set(50, -.59, 50);
  slab.receiveShadow = slab.castShadow = true;
  scene.add(slab);
  box(0x50617a, 50, -1.3, 50, 43.35, .53, 32.4);
  for (let x = 30; x <= 70; x += 4) box(0xbecdd6, x, 0, 50, .043, .018, 32.45);
  for (let z = 34; z < 66; z += 4) box(0xbecdd6, 50, 0, z, 43.45, .019, .043);

  // Cutaway walls, bumpers and the outbound loading bay.
  for (const x of [28.55, 71.45]) {
    box(steel, x, .27, 50, .32, .55, 32);
    for (const z of [37, 45, 53, 61]) {
      box(pale, x, 1.5, z, .4, 2.65, 7.84);
      box(steel, x, 2.88, z, .55, .18, 7.9);
      box(steel, x, 1.6, z - 3.9, .65, 3.2, .27);
    }
  }
  for (let x = 30; x < 71; x += 4) {
    box(0xd3e0e8, x, 2, 34.05, 3.95, 4, .5);
    box(steel, x, 4.02, 34.05, 4, .23, .68);
    box(0x7099b8, x, 2.9, 34.35, 3.73, 1.35, .1);
    box(steel, x, 2.9, 34.43, .09, 1.35, .1);
    box(steel, x - 1.95, 2.1, 34.1, .23, 4.2, .68);
  }
  for (const x of [40, 60]) {
    for (const side of [-1, 1]) box(0xffffff, x + side * 2.92, .018, 49.4, .13, .025, 26.8);
    for (let z = 39; z < 60; z += 2) box(0xffffff, x, .024, z, .16, .025, .97);
    box(0x91a3b4, x, .02, 61, 5.3, .035, 4.8);
    for (let i = -2; i <= 2; i++) box(0xffd37e, x + i * .84, .05, 64.32, .38, .04, 1, -.38);
  }
  for (const x of [32.6, 50, 67.4]) {
    const w = x === 50 ? 9 : 6.8;
    for (const dir of [-1,1]) {
      box(steel, x + dir * w / 2, .41, 65.93, .3, .82, .45);
      box(rail, x + dir * w / 2, .83, 65.93, .32, .21, .5);
    }
    box(steel, x, .28, 65.93, w, .13, .26);
    box(rail, x, .75, 65.93, w, .2, .27);
  }
  box(0x8195a8, 50, .026, 56, 7, .048, 5.8);
  for (const x of [46.52, 53.48]) box(0xffca51, x, .065, 56, .13, .06, 5.8);
  for (const z of [53.14, 58.86]) box(0xffca51, 50, .065, z, 7, .06, .14);
  for (let i = -3; i <= 3; i++) box(0xffd076, 50 + i * .86, .057, 58.2, .38, .035, .86, -.38);

  const carton = [0xc68551, 0xe4aa6f, 0xe9bd86, 0x6c94b4];
  function cargo(x, y, z, w, h, d, n) {
    box(carton[n % carton.length], x, y + h / 2, z, w, h, d);
    box(n % 4 === 3 ? 0xc3e1f5 : 0xffdfa4, x, y + h / 2, z, .17, h + .025, d + .025);
    box(0xfff8df, x + w * .24, y + h * .59, z + d / 2, .34, .28, .05);
  }
  for (const [i, [x, z, w, d]] of racks.entries()) {
    box(0x596c80, x, .1, z, w, .2, d);
    for (let bay = 0; bay <= 4; bay++) {
      const end = z - d / 2 + d * bay / 4;
      for (const side of [-1, 1]) {
        const post = x + side * (w / 2 - .11);
        box(steel, post, 2.18, end, .22, 4.36, .22);
        box(rail, post, .48, end, .36, .95, .36);
      }
      if (bay === 4) break;
      for (const level of [0, 1]) {
        const shelf = level * 2.06 + .27, mid = end + d / 8;
        box(0x667c93, x, shelf, mid, w, .18, d / 4);
        for (const side of [-1, 1]) box(0xff8a2c, x + side * w / 2, shelf, mid, .15, .26, d / 4);
        for (const side of [-1, 1]) {
          const n = i * 7 + bay * 3 + level * 9 + side + 1;
          if (n % 11 !== 1) cargo(x + side * .84, shelf + .1, mid, 1.52, 1.16 + n % 3 * .24, 3.03, n);
        }
      }
    }
    box(steel, x, 2.29, z + d / 2, w, .32, .25);
    box(0xffa334, x, 4.23, z + d / 2, w, .2, .25);
  }
  for (const [i, x] of [32, 67.8, 49.9].entries()) {
    const z = i === 2 ? 62.3 : 55.1;
    box(0x957353, x, .18, z, 3.6, .36, 3.1);
    for (const dir of [-1, 1]) cargo(x + dir * .82, .36, z, 1.47, 1.25, 2.8, i + 1);
    if (i !== 2) cargo(x, 1.62, z, 2, 1.15, 2.24, i);
  }
  const batch = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial(), parts.length);
  parts.forEach(({transform, color}, i) => {
    batch.setMatrixAt(i, transform);
    batch.setColorAt(i, new THREE.Color(color));
  });
  batch.receiveShadow = batch.castShadow = true;
  scene.add(batch);
}

function lighting(scene) {
  scene.add(new THREE.HemisphereLight(0xfffcf5, 0xc6d8ff, 1.85));
  const sun = new THREE.DirectionalLight(0xfff4df, 2.23);
  sun.position.set(22, 55, 70);
  sun.target.position.set(50, 0, 50);
  sun.castShadow = true;
  Object.assign(sun.shadow.camera, {left:-32, right:32, top:32, bottom:-32, near:1, far:120});
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.normalBias = .035;
  sun.shadow.bias = -.0003;
  sun.shadow.radius = 3;
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(180, 180), new THREE.ShadowMaterial({opacity:.14}));
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(50, -1.61, 50);
  ground.receiveShadow = true;
  scene.add(sun, sun.target, ground);
}

// All recordings follow these same paths. Their timing varies.
function route(scene, index) {
  const offset = index * 2;
  const points = [];
  for (const frame of runs[0].positions) {
    const point = new THREE.Vector3(frame[offset], .122, frame[offset + 1]);
    if (!points.at(-1)?.equals(point)) points.push(point);
  }
  const path = new THREE.CurvePath();
  points.slice(1).forEach((p, i) => path.add(new THREE.LineCurve3(points[i], p)));
  scene.add(new THREE.Mesh(new THREE.TubeGeometry(path, 100, .107, 6, false),
    new THREE.MeshBasicMaterial({color:routes[index]})));
  for (const [i, [x,z]] of targets.entries()) {
    if ((i === 0 ? 0 : 1) !== index) continue;
    const ring = new THREE.Mesh(new THREE.RingGeometry(1.56, 1.81, 48),
      new THREE.MeshBasicMaterial({color:routes[index]}));
    ring.rotation.x = -Math.PI/2;
    ring.position.set(x, .14, z);
    scene.add(ring);
  }
}

export function createScene(canvas) {
  const renderer = new THREE.WebGLRenderer({canvas, antialias:true, alpha:true});
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1,1,1,-1,.1,180);
  const models = createDeviceModels();
  warehouse(scene);
  lighting(scene);
  const rovers = colors.map((color, i) => {
    route(scene, i);
    const rover = new THREE.Group();
    models.populate(rover, 'wheeled', color);
    const locator = new THREE.Mesh(new THREE.RingGeometry(1.94, 2.22, 52),
      new THREE.MeshBasicMaterial({color:routes[i]}));
    locator.rotation.x = -Math.PI / 2;
    locator.position.y = .19;
    rover.add(locator);
    scene.add(rover);
    return rover;
  });
  let width, height;
  function resize(top) {
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height, false);
    camera.position.set(...(top ? [50, 80, 50.001] : [76, 49, 103]));
    camera.lookAt(50, .6, 50);
    const scale = Math.max((top ? 48 : 58) / width, (top ? 38 : 39) / height);
    const x = width * scale / 2, y = height * scale / 2;
    Object.assign(camera, {left:-x, right:x, top:y, bottom:-y});
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  }
  function draw(frame, headings) {
    const labels = rovers.map((rover, i) => {
      rover.position.set(frame[2*i], .08, frame[2*i+1]);
      rover.rotation.y = headings[i];
      const pos = rover.position.clone();
      pos.y = 3.4;
      pos.project(camera);
      return [(1 + pos.x) * width / 2, (1 - pos.y) * height / 2];
    });
    renderer.render(scene, camera);
    return labels;
  }
  return {resize, draw};
}
