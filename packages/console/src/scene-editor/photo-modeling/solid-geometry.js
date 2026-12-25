import * as T from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

export function solidRotation(p) {
  const k = Math.PI / 180;
  return new T.Euler(p.rx * k, p.ry * k, p.rz * k, 'XYZ');
}

export function rotationMatrix(p) {
  return new T.Matrix4().makeRotationFromEuler(solidRotation(p)).elements;
}

// All primitives span one unit along each axis before sizing. Align the
// intrinsic axis first, so a horizontal wheel's width is its thickness.
export function primitive(shape, axis) {
  let geometry;
  switch (shape) {
    case 'box':
      return new T.BoxGeometry();
    case 'rounded':
      return new RoundedBoxGeometry(1, 1, 1, 2, 0.08);
    case 'sphere':
      return new T.SphereGeometry(0.5, 32, 20);
    case 'cylinder':
      geometry = new T.CylinderGeometry(0.5, 0.5, 1, 32);
      break;
    case 'cone':
      geometry = new T.ConeGeometry(0.5, 1, 32);
      break;
    case 'ring':
      geometry = new T.TorusGeometry(0.38, 0.12, 12, 48).rotateX(-Math.PI / 2).scale(1, 1 / 0.24, 1);
      break;
    default:
      throw Error('未知部件形状。');
  }
  if (axis === 'x') geometry.rotateZ(-Math.PI / 2);
  if (axis === 'z') geometry.rotateX(Math.PI / 2);
  return geometry;
}
