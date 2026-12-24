# Amazon's SDK answers through reflection and must not be obfuscated.
-dontwarn com.amazon.**
-keep class com.amazon.** { *; }
-keepattributes *Annotation*

# Rust finds the plugin by this name (licensing.rs, other_store::init).
-keep class com.eeriegoesd.sidewire.amazon.AmazonIapPlugin { *; }
