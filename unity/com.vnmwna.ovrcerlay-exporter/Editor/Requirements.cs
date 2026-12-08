#if !(OVR_SDK && OVR_NDMF && OVR_LILTOON && OVR_VRM)
using System.Collections.Generic;
using System.IO;
using System.Linq;
using UnityEditor;

namespace OVRCerlay
{
    /// <summary>足りないものがあるプロジェクトでは、メニューから理由を伝える</summary>
    /// <remarks>
    /// NDMF VRM Exporter は、古い NDMF と一緒に入れるとコンパイルエラーになり、プロジェクト全体が止まる。
    /// そのため最初から展開せず、ほかの条件が揃っているときだけ追加する
    /// </remarks>
    internal static class Requirements
    {
        private const string Title = "oVRCerlay用VRMに書き出し";
        private const string Bundled = "Packages/com.vnmwna.ovrcerlay-exporter/Editor/NdmfVrmExporter.unitypackage";
        private const string Installed = "Packages/com.github.hkrn.ndmf-vrm-exporter";

        [MenuItem("GameObject/" + Title, false, 20)]
        private static void Show()
        {
            var missing = Missing();
            if (missing.Length > 0)
            {
                EditorUtility.DisplayDialog(Title,
                    "VRMの書き出しには、次のパッケージが必要です。\nVCC か ALCOM で追加・更新してから、もう一度試してください。\n\n"
                    + string.Join("\n", missing.Select(m => "・" + m)), "OK");
                return;
            }
            if (EditorUtility.DisplayDialog(Title,
                "初回の準備として、VRMへの変換に使う NDMF VRM Exporter (hkrn 作、MPL-2.0) をこのプロジェクトに追加します。\n終わると書き出し画面が開きます。", "追加する", "やめる")) Install();
        }

        internal static string[] Missing()
        {
            var missing = new List<string>();
#if !OVR_SDK
            missing.Add("VRChat SDK - Avatars 3.7 以上");
#endif
#if !OVR_NDMF
            missing.Add("NDMF (Non-Destructive Modular Framework) 1.8 以上");
#endif
#if !OVR_LILTOON
            missing.Add("lilToon 1.8 以上");
#endif
#if !OVR_VRM
            // 古い版が入っているときは、混ざらないよう VCC での更新に任せる
            if (Directory.Exists(Installed) || !File.Exists(Bundled)) missing.Add("NDMF VRM Exporter 1.5 以上");
#endif
            return missing.ToArray();
        }

        internal static void Install()
        {
            SessionState.SetInt("oVRCerlay.open", Selection.activeInstanceID);
            AssetDatabase.ImportPackage(Path.GetFullPath(Bundled), false);
        }
    }
}
#endif
