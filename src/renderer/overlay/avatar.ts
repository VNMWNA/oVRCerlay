import { MToonMaterial, VRMLoaderPlugin, VRMUtils, type VRM, type VRMHumanBoneName } from '@pixiv/three-vrm'
import { Euler, Matrix4, Mesh, Quaternion, Vector3, type Material, type Object3D } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { clamp, VOWELS, type Vowels } from '../../shared/motion.ts'
import type { HandSample, Vec3 } from '../../shared/types.ts'

/** 1 コマ分の姿勢。角度はラジアン、座標は x=本人の左 / y=上 / z=手前 */
export interface Pose {
  yaw: number
  pitch: number
  roll: number
  bodyYaw: number
  bodyPitch: number
  bodyRoll: number
  /** メートル */
  lift: number
  gazeYaw: number
  gazePitch: number
  blinkLeft: number
  blinkRight: number
  browInner: number
  browOuterLeft: number
  browOuterRight: number
  browDownLeft: number
  browDownRight: number
  vowels: Vowels
  leftHand: HandSample | null
  rightHand: HandSample | null
}

type Side = 'left' | 'right'
/**
 * 出し入れできる持ち物。VRM のノードの extras.ovrcerlayProp に
 * { name, hand: 'left' | 'right', grip: { IndexProximal: [x, y, z, w], … } } を書いておくと使える。
 * grip は握ったときの指の回転 (正規化ボーン)
 */
interface Prop {
  name: string
  hand: Side
  node: Object3D
  grip: Map<string, Quaternion>
}
interface MorphTarget {
  mesh: Mesh
  index: number
  /** VRM の表情からも動かされるか (その場合は毎フレーム加算し直す) */
  shared: boolean
}

// ドラッグ操作などで毎フレーム呼ばれるため、一時オブジェクトは使い回す
const q1 = new Quaternion()
const q2 = new Quaternion()
const q3 = new Quaternion()
const identity = new Quaternion()
const euler = new Euler()
const matrix = new Matrix4()

const HIDDEN_EXPRESSIONS = new Set<string>([
  ...VOWELS, 'blink', 'blinkLeft', 'blinkRight', 'lookUp', 'lookDown', 'lookLeft', 'lookRight', 'neutral'
])
/** 持ち物を胸の前で持つ腕。左手の向きで書き、右手は x を反転する。across は小指から人差し指への向きで、持ち物の上になる */
const HOLD = { upper: [0.1, -0.25, 0.08], lower: [-0.04, 0.14, 0.2], forward: [-0.5, 0.2, 0.84], across: [0, 1, 0] } satisfies Record<string, Vec3>

function findProp(root: Object3D): Prop | null {
  let found: Prop | null = null
  root.traverse((node) => {
    const data = node.userData.ovrcerlayProp as { name?: unknown; hand?: unknown; grip?: unknown } | undefined
    if (found || !data || (data.hand !== 'left' && data.hand !== 'right')) return
    const grip = new Map<string, Quaternion>()
    for (const [joint, q] of Object.entries(data.grip ?? {})) {
      if (Array.isArray(q) && q.length === 4 && q.every(Number.isFinite)) grip.set(data.hand + joint, new Quaternion(...(q as [number, number, number, number])).normalize())
    }
    found = { name: typeof data.name === 'string' && data.name ? data.name : '持ち物', hand: data.hand, node, grip }
  })
  return found
}

const FINGERS = ['Index', 'Middle', 'Ring', 'Little'] as const
const BROW_UP = /brow.*(up|raise)|BRW_Surprised|mayu.*(up|ue)|眉.*上|^上$/i
/** 眉を上げるモーフがないモデルで代わりに使う、困り眉 */
const BROW_WORRIED = /BRW_Sorrow|^困る$/i
const BROW_DOWN = /brow.*(down|lower|angry)|BRW_Angry|mayu.*(down|sh?ita)|眉.*下|^下$/i

const vec = (v: Vec3) => new Vector3(...v)

/**
 * lilToon の「輪郭線を奥へずらす」設定を再現する。MToon にはなく、口の中の輪郭線が顔を突き抜けて見えることがある。
 * 値は Unity 用の書き出しツールが、マテリアルの extras に書き込んでいる
 */
function pushOutlinesBack(root: Object3D) {
  const done = new Set<Material>()
  root.traverse((o) => {
    if (!(o instanceof Mesh)) return
    for (const m of [o.material].flat() as Material[]) {
      const bias = Number(m.userData.ovrcerlayOutlineBias)
      if (!(m instanceof MToonMaterial) || !m.isOutline || !(bias > 0) || done.has(m)) continue
      done.add(m)
      // 画面上の位置は変えず、奥行きだけをずらす
      m.vertexShader = m.vertexShader.replace(
        /}\s*$/,
        `  float outlineDepth = gl_Position.w + ${Math.min(bias, 0.1).toFixed(5)};
  gl_Position.z = ( projectionMatrix[ 3 ].z - projectionMatrix[ 2 ].z * outlineDepth ) / outlineDepth * gl_Position.w;
}`
      )
      m.needsUpdate = true
    }
  })
}

export class Avatar {
  readonly vrm: VRM
  readonly root: Object3D
  readonly name: string
  readonly version: string
  readonly headHeight: number
  /** 操作パネルに出す表情。標準名 surprised は VRM0 の独自表情も探して割り当てる */
  readonly expressions: string[]
  readonly browSupport: boolean
  readonly prop: Prop | null

  private readonly legacy: boolean
  private readonly surprised: string | undefined
  private readonly hasSplitBlink: boolean
  private readonly browExpressions = new Map<string, string>()
  private browUp: MorphTarget[] = []
  private browDown: MorphTarget[] = []
  private readonly hipsRestY: number
  private readonly weights = new Map<string, number>()
  private readonly handWeight = { left: 0, right: 0 }
  /** 持ち物を構えている度合い */
  private holdWeight = 0
  private readonly lastHand: Record<Side, HandSample | null> = { left: null, right: null }

  static async load(data: ArrayBuffer): Promise<Avatar> {
    const loader = new GLTFLoader()
    loader.register((parser) => new VRMLoaderPlugin(parser))
    const gltf = await loader.parseAsync(data, '').catch((error: unknown) => {
      throw new Error(`VRM を読み込めません。ファイルが壊れている可能性があります (${error instanceof Error ? error.message : error})`)
    })
    const vrm = gltf.userData.vrm as VRM | undefined
    if (!vrm) throw new Error('VRM の情報が含まれていないファイルです')
    VRMUtils.removeUnnecessaryVertices(gltf.scene)
    VRMUtils.combineSkeletons(gltf.scene)
    VRMUtils.rotateVRM0(vrm)
    return new Avatar(vrm)
  }

  private constructor(vrm: VRM) {
    this.vrm = vrm
    this.root = vrm.scene
    const { meta } = vrm
    this.legacy = meta.metaVersion === '0'
    this.name = (meta.metaVersion === '0' ? meta.title : meta.name) || '名称未設定'
    this.version = this.legacy ? 'VRM 0.x' : 'VRM 1.0'

    // 揺れもの・大きな動きで、画面内にあるメッシュが消えるのを防ぐ
    this.root.traverse((o) => (o.frustumCulled = false))
    pushOutlinesBack(this.root)
    this.root.updateWorldMatrix(true, true)
    this.hipsRestY = this.bone('hips')?.position.y ?? 0
    const height = this.bone('head')?.getWorldPosition(new Vector3()).y ?? 0
    // 原点が足元にないモデルでも、カメラが後ろへ回り込まないようにする
    this.headHeight = height > 0.05 && Number.isFinite(height) ? height : 1.4

    const names = (vrm.expressionManager?.expressions ?? []).map((e) => e.expressionName)
    this.hasSplitBlink = names.includes('blinkLeft') && names.includes('blinkRight')
    this.surprised = names.find((n) => n === 'surprised') ?? names.find((n) => /surprise|驚|びっくり/i.test(n))
    this.expressions = [
      ...(this.surprised ? ['surprised'] : []),
      ...names.filter((n) => !HIDDEN_EXPRESSIONS.has(n) && n !== this.surprised && !/^(brow|eye|jaw|mouth|cheek|nose|tongue)[A-Z]/i.test(n))
    ]
    this.findBrows(names)
    this.prop = findProp(this.root)
    this.browSupport = this.browExpressions.size > 0 || this.browUp.length > 0 || this.browDown.length > 0

    if (vrm.lookAt) vrm.lookAt.autoUpdate = false
  }

  /** VRM の標準表情には眉がないので、パーフェクトシンク用の表情か、眉のモーフを名前から探す */
  private findBrows(names: string[]) {
    for (const key of ['browInnerUp', 'browOuterUpLeft', 'browOuterUpRight', 'browDownLeft', 'browDownRight']) {
      const found = names.find((n) => n.toLowerCase() === key.toLowerCase())
      if (found) this.browExpressions.set(key, found)
    }
    if (this.browExpressions.size > 0) return

    const bound = new Set<string>()
    for (const expression of this.vrm.expressionManager?.expressions ?? []) {
      for (const bind of expression.binds) {
        if ('primitives' in bind && 'index' in bind) {
          for (const mesh of bind.primitives as Mesh[]) bound.add(`${mesh.uuid}/${bind.index as number}`)
        }
      }
    }
    const find = (pattern: RegExp) => {
      let chosen: string | undefined
      const targets: MorphTarget[] = []
      this.root.traverse((o) => {
        if (!(o instanceof Mesh) || !o.morphTargetDictionary) return
        chosen ??= Object.keys(o.morphTargetDictionary).find((n) => pattern.test(n))
        const index = chosen === undefined ? undefined : o.morphTargetDictionary[chosen]
        if (index !== undefined) targets.push({ mesh: o, index, shared: bound.has(`${o.uuid}/${index}`) })
      })
      return targets
    }
    this.browUp = find(BROW_UP)
    if (!this.browUp.length) this.browUp = find(BROW_WORRIED)
    this.browDown = find(BROW_DOWN)
  }

  private bone(name: string) {
    return this.vrm.humanoid.getNormalizedBoneNode(name as VRMHumanBoneName)
  }

  /** VRM0 は -Z 向きのモデルを 180 度回して表示しているので、回転軸の x/z を反転して合わせる */
  private rotate(name: string, q: Quaternion) {
    const node = this.bone(name)
    if (!node) return
    node.quaternion.copy(q)
    if (this.legacy) {
      node.quaternion.x *= -1
      node.quaternion.z *= -1
    }
  }

  private rotateEuler(name: string, x: number, y: number, z: number) {
    this.rotate(name, q3.setFromEuler(euler.set(x, y, z, 'YXZ')))
  }

  update(dt: number, pose: Pose, expression: string, holdProp: boolean) {
    if (this.prop) {
      this.holdWeight += ((holdProp ? 1 : 0) - this.holdWeight) * (1 - Math.exp(-dt / 0.15))
      // しまうときは、腕を下ろし終えるころに消す
      this.prop.node.visible = holdProp || this.holdWeight > 0.1
    }
    this.applyBody(pose)
    this.applyArm('left', pose.leftHand, dt)
    this.applyArm('right', pose.rightHand, dt)
    this.applyFace(dt, pose, expression)
    this.vrm.update(dt)
    if (this.browUp.length || this.browDown.length) {
      const up = Math.max(pose.browInner, (pose.browOuterLeft + pose.browOuterRight) / 2)
      const down = (pose.browDownLeft + pose.browDownRight) / 2
      this.applyMorph(this.browUp, clamp(up - down))
      this.applyMorph(this.browDown, clamp(down - up))
    }
  }

  private applyMorph(targets: MorphTarget[], value: number) {
    for (const { mesh, index, shared } of targets) {
      const influences = mesh.morphTargetInfluences
      if (influences) influences[index] = clamp(shared ? influences[index]! + value : value)
    }
  }

  private readonly bodyQuat = new Quaternion()

  private applyBody(p: Pose) {
    const hips = this.bone('hips')
    if (hips) hips.position.y = this.hipsRestY + p.lift

    const body = this.bodyQuat.setFromEuler(euler.set(p.bodyPitch, p.bodyYaw, p.bodyRoll, 'YXZ'))
    // 同じ軸の回転を分配するので、合成すると body に戻る
    const upper = this.bone('upperChest') !== null
    const chest = this.bone('chest') !== null
    const share = { spine: chest ? 0.4 : 1, chest: chest ? (upper ? 0.35 : 0.6) : 0, upperChest: chest && upper ? 0.25 : 0 }
    for (const [name, ratio] of Object.entries(share)) this.rotate(name, q1.slerpQuaternions(identity, body, ratio))

    // 体が傾いても、頭は認識した向きになるよう差分を首と頭に分ける
    q1.setFromEuler(euler.set(p.pitch, p.yaw, p.roll, 'YXZ')).premultiply(q2.copy(body).invert())
    q2.slerpQuaternions(identity, q1, 0.4)
    this.rotate('neck', q2)
    this.rotate('head', q1.premultiply(q2.invert()))
  }

  /** 上腕・前腕・手のひらの向きから、肩から手首までの回転を求める。parent は胸の向き */
  private solveArm(side: Side, parent: Quaternion, upperTo: Vector3, lowerTo: Vector3, forward: Vector3, across: Vector3) {
    const axis = new Vector3(side === 'left' ? 1 : -1, 0, 0)
    const chain = parent.clone()
    const upper = new Quaternion().setFromUnitVectors(axis, upperTo.normalize().applyQuaternion(chain.clone().invert()))
    chain.multiply(upper)
    const lower = new Quaternion().setFromUnitVectors(axis, lowerTo.normalize().applyQuaternion(chain.clone().invert()))
    chain.multiply(lower)

    // 手首: 手のひらの 3 軸 (中指方向・人差し指側・その法線) を基準姿勢の 3 軸に合わせる
    const basis = (f: Vector3, a: Vector3) => {
      f.normalize()
      a.normalize().addScaledVector(f, -a.dot(f))
      // 指が一直線に重なって見えるなどで向きが決まらないときは、手首を曲げない
      if (f.lengthSq() < 0.5 || a.lengthSq() < 1e-6) return null
      a.normalize()
      return new Quaternion().setFromRotationMatrix(matrix.makeBasis(f, a, new Vector3().crossVectors(f, a)))
    }
    const palm = basis(forward, across)
    const palmRest = basis(axis.clone(), new Vector3(0, 0, 1))
    if (!palm || !palmRest) return { upper, lower, wrist: new Quaternion() }
    const wrist = chain.invert().multiply(palm.multiply(palmRest.invert()))
    // ひねりきれない角度は途中で止める
    const angle = 2 * Math.acos(clamp(Math.abs(wrist.w)))
    if (angle > 1.5) wrist.slerpQuaternions(identity, wrist.clone(), 1.5 / angle)
    return { upper, lower, wrist }
  }

  private applyArm(side: Side, sample: HandSample | null, dt: number) {
    const s = side === 'left' ? 1 : -1
    const weight = (this.handWeight[side] += ((sample ? 1 : 0) - this.handWeight[side]) * (1 - Math.exp(-dt / 0.15)))
    if (sample) this.lastHand[side] = sample
    if (weight < 0.01) this.lastHand[side] = null
    const hand = this.lastHand[side]

    // 手を追跡していないときの腕。自然に下ろすか、持ち物を胸の前で持つ
    const hold = this.prop?.hand === side ? this.holdWeight : 0
    const turn = (x: number, y: number, z: number) => new Quaternion().setFromEuler(new Euler(x, y, z, 'YXZ'))
    const rest = { upper: turn(0, 0, -1.22 * s), lower: turn(0, -0.22 * s, 0), wrist: turn(0, 0, -0.08 * s) }
    if (hold > 0.001) {
      const to = ([x, y, z]: Vec3) => new Vector3(x * s, y, z)
      // 体が傾いたら腕も一緒に傾くよう、胸を基準に組み立てる
      const held = this.solveArm(side, identity, to(HOLD.upper), to(HOLD.lower), to(HOLD.forward), to(HOLD.across))
      for (const key of ['upper', 'lower', 'wrist'] as const) rest[key].slerp(held[key], hold)
    }
    const finger = (name: string, x: number, y: number, z: number) => {
      const q = q3.setFromEuler(euler.set(x, y, z, 'YXZ'))
      const grip = hold > 0.001 ? this.prop?.grip.get(side + name) : undefined
      this.rotate(side + name, grip ? q.slerp(grip, hold) : q)
    }
    if (!hand) {
      this.rotateEuler(`${side}Shoulder`, 0, 0, -0.04 * s)
      this.rotate(`${side}UpperArm`, rest.upper)
      this.rotate(`${side}LowerArm`, rest.lower)
      this.rotate(`${side}Hand`, rest.wrist)
      for (const name of FINGERS) {
        for (const joint of ['Proximal', 'Intermediate', 'Distal']) finger(name + joint, 0, 0, -0.2 * s)
      }
      for (const joint of ['Metacarpal', 'Proximal', 'Distal']) finger(`Thumb${joint}`, 0, 0.1 * s, 0)
      return
    }

    const at = (i: number) => vec(hand.points[i]!)
    const direction = (v: Vec3) => {
      const d = vec(v).normalize()
      // 奥行きは誤差が大きい。腕が背中側へ回り込む姿勢は避ける
      d.z = Math.max(d.z, -0.2)
      return d
    }
    const tracked = this.solveArm(side, this.bodyQuat, direction(hand.upper), direction(hand.lower), at(9).sub(at(0)), at(5).sub(at(17)))
    this.rotateEuler(`${side}Shoulder`, 0, 0, -0.04 * s * (1 - weight))
    this.rotate(`${side}UpperArm`, rest.upper.slerp(tracked.upper, weight))
    this.rotate(`${side}LowerArm`, rest.lower.slerp(tracked.lower, weight))
    this.rotate(`${side}Hand`, rest.wrist.slerp(tracked.wrist, weight))

    const bend = (a: number, b: number, c: number) => at(b).sub(at(a)).angleTo(at(c).sub(at(b)))
    FINGERS.forEach((name, i) => {
      const base = 5 + i * 4
      const chain = [0, base, base + 1, base + 2, base + 3] as const
      ;['Proximal', 'Intermediate', 'Distal'].forEach((joint, j) => {
        const curl = clamp(bend(chain[j]!, chain[j + 1]!, chain[j + 2]!) - (j === 0 ? 0.15 : 0.05), 0, 1.6)
        finger(name + joint, 0, 0, -s * (0.2 + (curl - 0.2) * weight))
      })
    })
    const thumb = clamp(bend(1, 2, 3), 0, 1) * 0.6 * weight
    finger('ThumbMetacarpal', 0, thumb * 0.4 * s, 0)
    finger('ThumbProximal', 0, (0.1 + thumb) * s, 0)
    finger('ThumbDistal', 0, (0.1 + thumb) * s, 0)
  }

  private applyFace(dt: number, p: Pose, expression: string) {
    const manager = this.vrm.expressionManager
    if (!manager) return

    const active = expression === 'surprised' ? (this.surprised ?? '') : expression
    if (active && !this.weights.has(active) && manager.getExpression(active)) this.weights.set(active, 0)
    let strongest = 0
    for (const [name, weight] of this.weights) {
      const next = weight + ((name === active ? 1 : 0) - weight) * (1 - Math.exp(-dt / 0.07))
      manager.setValue(name, next < 0.005 ? 0 : next)
      if (next < 0.005 && name !== active) this.weights.delete(name)
      else this.weights.set(name, next)
      strongest = Math.max(strongest, next)
    }

    // VRM1 は表情側でまばたき・口の抑制を指定できる。VRM0 にはないため、破綻しないよう弱める
    const eyes = this.legacy ? 1 - strongest : 1
    const mouth = this.legacy ? 1 - strongest * 0.4 : 1
    if (this.hasSplitBlink) {
      manager.setValue('blinkLeft', p.blinkLeft * eyes)
      manager.setValue('blinkRight', p.blinkRight * eyes)
    } else {
      manager.setValue('blink', ((p.blinkLeft + p.blinkRight) / 2) * eyes)
    }
    for (const vowel of VOWELS) manager.setValue(vowel, p.vowels[vowel] * mouth)

    const brows: Record<string, number> = {
      browInnerUp: p.browInner,
      browOuterUpLeft: p.browOuterLeft,
      browOuterUpRight: p.browOuterRight,
      browDownLeft: p.browDownLeft,
      browDownRight: p.browDownRight
    }
    for (const [key, name] of this.browExpressions) manager.setValue(name, brows[key]!)

    if (this.vrm.lookAt) {
      this.vrm.lookAt.yaw = (p.gazeYaw * 180) / Math.PI
      this.vrm.lookAt.pitch = (p.gazePitch * 180) / Math.PI
    }
  }

  dispose() {
    this.root.removeFromParent()
    VRMUtils.deepDispose(this.root)
  }
}
