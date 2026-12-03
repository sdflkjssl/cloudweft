using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Xml.Linq;

namespace Plinth.Windows
{
    // NTFS owns local materialized bytes; this journal owns durable intent and
    // the exact remote content version observed before edits.
    internal sealed class SyncJournal
    {
        private readonly object gate = new object();
        private readonly string file;
        private readonly Dictionary<string,string> versions = new Dictionary<string,string>(StringComparer.Ordinal);
        private readonly Dictionary<string,bool> pending = new Dictionary<string,bool>(StringComparer.OrdinalIgnoreCase);

        internal SyncJournal(string root, string provider)
        {
            string key;
            using (SHA256 sha = SHA256.Create())
                key = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(root.ToUpperInvariant()+"\n"+provider))).Replace("-","");
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Plinth", "sync-state");
            Directory.CreateDirectory(dir);
            file = Path.Combine(dir,key+".xml");
            if (!File.Exists(file)) return;
            // A damaged journal is a safety error; never silently reset it.
            XElement doc = XElement.Load(file);
            foreach (XElement e in doc.Elements("version"))
                versions.Add((string)e.Attribute("id"), (string)e.Attribute("value"));
            foreach (XElement e in doc.Elements("pending"))
                pending.Add((string)e.Attribute("path"), (bool)e.Attribute("conflict"));
        }

        private void Save()
        {
            XElement doc = new XElement("sync");
            foreach (var pair in versions)
                doc.Add(new XElement("version",new XAttribute("id",pair.Key),new XAttribute("value",pair.Value)));
            foreach (var pair in pending)
                doc.Add(new XElement("pending",new XAttribute("path",pair.Key),new XAttribute("conflict",pair.Value)));
            string tmp=file+"."+Guid.NewGuid().ToString("N")+".tmp";
            try
            {
                using (FileStream stream=new FileStream(tmp,FileMode.CreateNew,FileAccess.Write,FileShare.None))
                { doc.Save(stream); stream.Flush(true); }
                if (File.Exists(file)) File.Replace(tmp,file,null);
                else File.Move(tmp,file);
            }
            finally { if (File.Exists(tmp)) File.Delete(tmp); }
        }

        internal string Version(string id)
        {
            lock (gate)
            {
                string result;
                return versions.TryGetValue(id,out result) ? result : null;
            }
        }

        internal void Observe(string id,string version,bool replace)
        {
            if (String.IsNullOrEmpty(id) || String.IsNullOrEmpty(version)) return;
            lock (gate)
            {
                string old;
                if (versions.TryGetValue(id,out old) && (!replace || old==version)) return;
                versions[id]=version;
                Save();
            }
        }

        internal void Enqueue(string path)
        {
            lock (gate)
            {
                if (pending.ContainsKey(path)) return;
                pending.Add(path,false);
                Save();
            }
        }

        internal void Complete(string path)
        {
            lock (gate) { if (pending.Remove(path)) Save(); }
        }

        internal void Conflict(string path)
        {
            lock (gate) { pending[path]=true; Save(); }
        }

        internal bool IsConflict(string path)
        {
            lock (gate) { bool value; return pending.TryGetValue(path,out value) && value; }
        }

        internal string[] Retryable()
        {
            lock (gate)
            {
                List<string> result=new List<string>();
                foreach (var pair in pending) if (!pair.Value) result.Add(pair.Key);
                return result.ToArray();
            }
        }
    }
}
