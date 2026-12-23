# Huawei's own list ("Configuring Obfuscation Scripts", HUAWEI IAP guide):
# the HMS Core SDK must not be obfuscated.
-ignorewarnings
-keepattributes *Annotation*
-keepattributes Exceptions
-keepattributes InnerClasses
-keepattributes Signature
-keepattributes SourceFile,LineNumberTable
-keep class com.huawei.hianalytics.**{*;}
-keep class com.huawei.updatesdk.**{*;}
-keep class com.huawei.hms.**{*;}

# Rust finds the plugin by this name (licensing.rs, huawei::init).
-keep class com.eeriegoesd.sidewire.huawei.HuaweiIapPlugin { *; }
