using System;
using System.IO;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;

// Build-time Win32 resource editor. Existing icon group names/languages are
// preserved. New image IDs avoid every existing numeric RT_ICON resource.
public static class CuePointIconResource {
    const ushort RT_ICON = 3, RT_GROUP_ICON = 14;
    delegate bool NameCallback(IntPtr module, IntPtr type, IntPtr name, IntPtr param);
    delegate bool LangCallback(IntPtr module, IntPtr type, IntPtr name, ushort lang, IntPtr param);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr LoadLibraryEx(string file, IntPtr reserved, uint flags);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool FreeLibrary(IntPtr module);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool EnumResourceNames(IntPtr module, IntPtr type, NameCallback callback, IntPtr param);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool EnumResourceLanguages(IntPtr module, IntPtr type, IntPtr name, LangCallback callback, IntPtr param);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr BeginUpdateResource(string file, bool deleteExisting);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool UpdateResource(IntPtr update, IntPtr type, IntPtr name, ushort lang, byte[] bytes, uint length);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool EndUpdateResource(IntPtr update, bool discard);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr FindResourceEx(IntPtr module, IntPtr type, IntPtr name, ushort lang);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint SizeofResource(IntPtr module, IntPtr resource);
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr LoadResource(IntPtr module, IntPtr resource);
    [DllImport("kernel32.dll")] static extern IntPtr LockResource(IntPtr resource);
    static IntPtr Id(int n) { return new IntPtr(n); }
    static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    sealed class Group { public int Id; public string Name; public ushort Language; }
    static bool Numeric(IntPtr p) { return ((ulong)p.ToInt64() >> 16) == 0; }
    static IntPtr GroupName(Group g) { return g.Name == null ? Id(g.Id) : Marshal.StringToHGlobalUni(g.Name); }
    static void FreeName(Group g, IntPtr p) { if (g.Name != null) Marshal.FreeHGlobal(p); }
    static void Put(IntPtr handle, int type, IntPtr name, ushort lang, byte[] data) { Check(UpdateResource(handle, Id(type), name, lang, data, (uint)data.Length)); }
    static void Verify(IntPtr module, int type, IntPtr name, ushort lang, byte[] expected) {
        var found=FindResourceEx(module,Id(type),name,lang); Check(found!=IntPtr.Zero);
        if(SizeofResource(module,found)!=expected.Length) throw new InvalidDataException("Resource size differs");
        var p=LockResource(LoadResource(module,found));Check(p!=IntPtr.Zero);
        var bytes=new byte[expected.Length];Marshal.Copy(p,bytes,0,bytes.Length);
        for(int i=0;i<bytes.Length;i++)if(bytes[i]!=expected[i])throw new InvalidDataException("Resource bytes differ");
    }
    public static void Install(string exe,string ico) {
        var bytes=File.ReadAllBytes(ico);int count=BitConverter.ToUInt16(bytes,4);
        if(count<1||count>32)throw new InvalidDataException("Invalid ICO count");
        var groups=new List<Group>();var used=new HashSet<int>();
        var module=LoadLibraryEx(exe,IntPtr.Zero,0x00000002|0x00000020);Check(module!=IntPtr.Zero);
        try {
            Check(EnumResourceNames(module,Id(RT_ICON),delegate(IntPtr m,IntPtr t,IntPtr n,IntPtr p){if(Numeric(n))used.Add(n.ToInt32());return true;},IntPtr.Zero));
            Check(EnumResourceNames(module,Id(RT_GROUP_ICON),delegate(IntPtr m,IntPtr t,IntPtr n,IntPtr p){
                int id=Numeric(n)?n.ToInt32():0;string name=Numeric(n)?null:Marshal.PtrToStringUni(n);
                return EnumResourceLanguages(m,t,n,delegate(IntPtr mm,IntPtr tt,IntPtr nn,ushort lang,IntPtr pp){groups.Add(new Group{Id=id,Name=name,Language=lang});return true;},IntPtr.Zero);
            },IntPtr.Zero));
        } finally { Check(FreeLibrary(module)); }
        if(groups.Count==0)throw new InvalidDataException("Electron icon group not found");
        var images=new byte[count][];var ids=new int[count];var groupBytes=new byte[6+14*count];Array.Copy(bytes,groupBytes,6);
        int next=30000;
        for(int i=0;i<count;i++){
            int offset=6+16*i,len=checked((int)BitConverter.ToUInt32(bytes,offset+8)),start=checked((int)BitConverter.ToUInt32(bytes,offset+12));
            images[i]=new byte[len];Array.Copy(bytes,start,images[i],0,len);
            while(used.Contains(next))next++;if(next>65535)throw new InvalidDataException("No icon resource IDs");ids[i]=next++;
            Array.Copy(bytes,offset,groupBytes,6+14*i,12);Array.Copy(BitConverter.GetBytes((ushort)ids[i]),0,groupBytes,6+14*i+12,2);
        }
        var update=BeginUpdateResource(exe,false);Check(update!=IntPtr.Zero);bool ended=false;
        try {
            var langs=new HashSet<ushort>();
            foreach(var g in groups){
                if(langs.Add(g.Language))for(int i=0;i<count;i++)Put(update,RT_ICON,Id(ids[i]),g.Language,images[i]);
                var name=GroupName(g);try{Put(update,RT_GROUP_ICON,name,g.Language,groupBytes);}finally{FreeName(g,name);}
            }
            ended=true;Check(EndUpdateResource(update,false));
        } finally {if(!ended)EndUpdateResource(update,true);}
        module=LoadLibraryEx(exe,IntPtr.Zero,0x00000002|0x00000020);Check(module!=IntPtr.Zero);
        try {foreach(var g in groups){var name=GroupName(g);try{Verify(module,RT_GROUP_ICON,name,g.Language,groupBytes);}finally{FreeName(g,name);}for(int i=0;i<count;i++)Verify(module,RT_ICON,Id(ids[i]),g.Language,images[i]);}}
        finally{Check(FreeLibrary(module));}
    }
}
