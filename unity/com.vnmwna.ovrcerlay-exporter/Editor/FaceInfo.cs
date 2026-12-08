#if OVR_SDK && OVR_NDMF && OVR_LILTOON && OVR_VRM
using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using UnityEditor;
using UnityEditor.Animations;
using UnityEngine;
using VRC.SDK3.Avatars.Components;

namespace OVRCerlay
{
    internal enum Slot { None, Other, Happy, Angry, Sad, Relaxed, Surprised }

    internal sealed class FaceExpression
    {
        public string Name;
        public string Guid;
        public Slot Slot;
        /// <summary>モーフ名 → 重み (クリップに書かれているものだけ)</summary>
        public Dictionary<string, float> Weights;
        public Texture2D Thumbnail;
    }

    /// <summary>アバターの設定から、基本の顔・表情・まばたき・眉を探す</summary>
    internal sealed class FaceInfo
    {
        private const string Prefix = "blendShape.";
        /// <summary>1つのレイヤーに表情がこれ以上あれば、表情を切り替えるレイヤーとみなす</summary>
        private const int ExpressionLayerSize = 3;

        public readonly SkinnedMeshRenderer Mesh;
        public readonly List<FaceExpression> Expressions = new();
        /// <summary>何もしていないときに FX が書き込む重み</summary>
        public readonly Dictionary<string, float> Idle = new();
        public readonly string[] Blink, BlinkLeft, BlinkRight;
        public readonly string BrowUp, BrowDown;
        public readonly HashSet<string> Names;

        public FaceInfo(VRCAvatarDescriptor avatar)
        {
            Mesh = FindMesh(avatar);
            if (!Mesh) { Names = new HashSet<string>(); Blink = BlinkLeft = BlinkRight = Array.Empty<string>(); return; }
            var mesh = Mesh.sharedMesh;
            var names = Enumerable.Range(0, mesh.blendShapeCount).Select(mesh.GetBlendShapeName).ToArray();
            Names = names.ToHashSet();

            BlinkLeft = One(FindBlink(names, "L"));
            BlinkRight = One(FindBlink(names, "R"));
            var eyes = avatar.customEyeLookSettings;
            var lid = avatar.enableEyeLook && eyes.eyelidType == VRCAvatarDescriptor.EyelidType.Blendshapes && eyes.eyelidsSkinnedMesh == Mesh
                && eyes.eyelidsBlendshapes?.Length > 0 && eyes.eyelidsBlendshapes[0] >= 0 && eyes.eyelidsBlendshapes[0] < names.Length
                ? names[eyes.eyelidsBlendshapes[0]] : FindBlink(names, "");
            Blink = lid != null ? One(lid) : BlinkLeft.Concat(BlinkRight).ToArray();

            BrowUp = FindBrow(names, @"(brow|mayu|眉).*(up|raise|ue|上)");
            BrowDown = FindBrow(names, @"(brow|mayu|眉).*(down|lower|sh?ita|下)");
            FindExpressions(avatar);
        }

        private static string[] One(string name) => name == null ? Array.Empty<string>() : new[] { name };

        private static SkinnedMeshRenderer FindMesh(VRCAvatarDescriptor avatar)
        {
            if (avatar.VisemeSkinnedMesh && avatar.VisemeSkinnedMesh.sharedMesh) return avatar.VisemeSkinnedMesh;
            var all = avatar.GetComponentsInChildren<SkinnedMeshRenderer>().Where(s => s.sharedMesh && s.sharedMesh.blendShapeCount > 0).ToArray();
            return all.FirstOrDefault(s => s.name is "Body" or "Face") ?? all.OrderByDescending(s => s.sharedMesh.blendShapeCount).FirstOrDefault();
        }

        private static string FindBlink(string[] names, string side)
        {
            var tail = side switch
            {
                "L" => @"([_. ]?(L|left)|左)$",
                "R" => @"([_. ]?(R|right)|右)$",
                _ => "$"
            };
            var patterns = new[]
            {
                @"^(vrc\.)?(eyes?_?|eyelid_?)?blink" + tail,
                @"^(eyes?|eyelid)_?closed?" + tail,
                @"^(まばたき|瞬き|目閉じ|目を閉じる)" + (side == "" ? "$" : tail),
                side == "L" ? @"^(wink|ウィンク|ウインク)([_. ]?(L|left)|左)?$" : side == "R" ? @"^(wink|ウィンク|ウインク)([_. ]?(R|right)|右)$" : @"blink$"
            };
            return patterns.Select(p => names.FirstOrDefault(n => Regex.IsMatch(n, p, RegexOptions.IgnoreCase))).FirstOrDefault(n => n != null);
        }

        // 左右別や「もっと上」より、短い名前の基本のモーフを優先する
        private static string FindBrow(string[] names, string pattern) =>
            names.Where(n => Regex.IsMatch(n, pattern, RegexOptions.IgnoreCase) && !Regex.IsMatch(n, @"([_. ](L|R)|left|right|左|右)$", RegexOptions.IgnoreCase))
                .OrderBy(n => n.Length).FirstOrDefault();

        // ---- 表情 -------------------------------------------------------------

        private void FindExpressions(VRCAvatarDescriptor avatar)
        {
            var path = AnimationUtility.CalculateTransformPath(Mesh.transform, avatar.transform);
            var weights = new Dictionary<string, float>();
            // 同じ名前のモーフを持つモデルもある
            for (var i = 0; i < Mesh.sharedMesh.blendShapeCount; i++) weights.TryAdd(Mesh.sharedMesh.GetBlendShapeName(i), Mesh.GetBlendShapeWeight(i));
            var visemes = (avatar.VisemeBlendShapes ?? Array.Empty<string>()).Where(v => v != null).ToHashSet();
            var ignored = Blink.Concat(BlinkLeft).Concat(BlinkRight).Concat(visemes).ToHashSet();
            var cache = new Dictionary<AnimationClip, Dictionary<string, float>>();

            Dictionary<string, float> Read(AnimationClip clip)
            {
                if (cache.TryGetValue(clip, out var found)) return found;
                return cache[clip] = AnimationUtility.GetCurveBindings(clip)
                    .Where(b => b.path == path && b.type == typeof(SkinnedMeshRenderer) && b.propertyName.StartsWith(Prefix) && Names.Contains(b.propertyName.Substring(Prefix.Length)))
                    .GroupBy(b => b.propertyName.Substring(Prefix.Length))
                    .ToDictionary(g => g.Key, g => AnimationUtility.GetEditorCurve(clip, g.First()).Evaluate(clip.length));
            }

            // 長いクリップは AFK やダンスなので除く
            bool IsFace(AnimationClip clip) => clip.length <= 2f && !Regex.IsMatch(clip.name, @"blink|まばたき|afk|lip.?sync|viseme|proxy_", RegexOptions.IgnoreCase)
                && Read(clip).Any(w => w.Value > 5f && !ignored.Contains(w.Key));

            var layers = Controllers(avatar).SelectMany(c => c.layers).Where(l => l.stateMachine).Select(l => (
                // 最初のステートが空で、すぐ「通常の顔」へ移る作りもある
                idle: States(l.stateMachine).OrderByDescending(s => s == l.stateMachine.defaultState)
                    .Where(s => s == l.stateMachine.defaultState || Regex.IsMatch(s.name, @"default|idle|neutral|normal|通常|無表情|デフォルト", RegexOptions.IgnoreCase))
                    .SelectMany(s => Clips(s.motion).Take(1)).FirstOrDefault(c => Read(c).Count > 0),
                faces: States(l.stateMachine).SelectMany(s => Clips(s.motion)).Distinct().Where(IsFace).ToArray()
            )).Where(l => l.faces.Length >= ExpressionLayerSize).ToArray();

            foreach (var (idle, _) in layers)
                if (idle) foreach (var (name, value) in Read(idle)) Idle[name] = value;

            bool Changes(AnimationClip clip) => Read(clip).Any(w =>
                !ignored.Contains(w.Key) && Mathf.Abs(w.Value - (Idle.TryGetValue(w.Key, out var i) ? i : weights[w.Key])) > 1f);

            var used = new HashSet<string>();
            foreach (var clip in layers.SelectMany(l => l.faces).Distinct().Where(Changes).OrderBy(c => c.name, StringComparer.OrdinalIgnoreCase))
            {
                if (!AssetDatabase.TryGetGUIDAndLocalFileIdentifier(clip, out var guid, out long id)) continue;
                var name = Label(clip.name);
                for (var n = 2; !used.Add(name); n++) name = Label(clip.name) + n;
                Expressions.Add(new FaceExpression { Name = name, Guid = guid + id, Weights = Read(clip), Slot = Slot.Other });
            }
            // 同じ標準表情の候補がいくつもあるときは、最初の1つだけを割り当てる
            foreach (var (slot, pattern) in Guesses)
            {
                var hit = Expressions.FirstOrDefault(e => e.Slot == Slot.Other && Words(e.Name).Any(w => Regex.IsMatch(w, "^(" + pattern + ")$", RegexOptions.IgnoreCase)));
                if (hit != null) hit.Slot = slot;
            }
        }

        private static readonly (Slot, string)[] Guesses =
        {
            (Slot.Happy, @"happy|joy|smile\d*|egao|nik[ao]|nikoniko|nikkori|warai|.*(笑|喜|にこ|にっこり).*"),
            (Slot.Angry, @"angry|anger|ira|iraira|oko|okori|ikari|punpun|mukatsuki|.*(怒|おこ|ぷんぷん|むか).*"),
            (Slot.Sad, @"sad|sorrow|cry|crying|kanashi[mi]?|naki|nakigao|boronaki|shobon|.*(悲|哀|泣|しょぼん).*"),
            (Slot.Surprised, @"surprised?|odoroki|bikkuri|kirakira|orooro|.*(驚|びっくり|きらきら).*"),
            (Slot.Relaxed, @"relax|relaxed|fun|funya|nagomi|yasuragi|tere|suya|.*(和|なごみ|リラックス|照).*")
        };

        private static IEnumerable<string> Words(string name) => Regex.Split(name, @"(?<=[a-z])(?=[A-Z])|[\s_\-.]+|(?<=\D)(?=\d)").Where(w => w.Length > 0);

        /// <summary>「Facial_13_Kirakira 1」→「Kirakira」</summary>
        private static string Label(string clip)
        {
            var s = Regex.Replace(clip, @"^(facial|face|fasial|faciaal|expression|exp|表情)(?=[_\-\s\dA-Z])[_\-\s]*", "", RegexOptions.IgnoreCase);
            s = Regex.Replace(s, @"^\d+[_\-\s]+", "");
            s = Regex.Replace(s, @"\s+\d+$", "").Trim(' ', '_', '-');
            return s.Length > 0 ? s : clip;
        }

        private static IEnumerable<AnimatorController> Controllers(VRCAvatarDescriptor avatar)
        {
            var found = avatar.baseAnimationLayers.Where(l => l.type == VRCAvatarDescriptor.AnimLayerType.FX && !l.isDefault).Select(l => l.animatorController).ToList();
            // Modular Avatar で後から足される FX。型を直接参照せず、入っていないプロジェクトでも動くようにする
            foreach (var m in avatar.GetComponentsInChildren<MonoBehaviour>())
            {
                if (!m || m.GetType().Name != "ModularAvatarMergeAnimator") continue;
                var so = new SerializedObject(m);
                if (so.FindProperty("layerType")?.intValue != (int)VRCAvatarDescriptor.AnimLayerType.FX) continue;
                found.Add(so.FindProperty("animator")?.objectReferenceValue as RuntimeAnimatorController);
            }
            return found.Select(c => c is AnimatorOverrideController o ? o.runtimeAnimatorController : c).OfType<AnimatorController>().Distinct();
        }

        private static IEnumerable<AnimatorState> States(AnimatorStateMachine machine) =>
            machine.states.Select(s => s.state).Concat(machine.stateMachines.SelectMany(c => States(c.stateMachine)));

        private static IEnumerable<AnimationClip> Clips(Motion motion) => motion switch
        {
            AnimationClip clip => new[] { clip },
            BlendTree tree => tree.children.SelectMany(c => Clips(c.motion)),
            _ => Array.Empty<AnimationClip>()
        };
    }
}
#endif
