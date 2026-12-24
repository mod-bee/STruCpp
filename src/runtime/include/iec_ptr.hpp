// SPDX-License-Identifier: GPL-3.0-only WITH STruCpp-runtime-exception
// Copyright (c) 2025 Autonomy®
// This file is part of the STruC++ Runtime Library and is covered by the
// STruC++ Runtime Library Exception. See COPYING.RUNTIME for details.
/**
 * STruC++ Runtime - IEC Pointer Type
 *
 * Provides IEC_Ptr<T>, a smart pointer wrapper that handles the type-punning
 * semantics of IEC 61131-3 POINTER TO. In CODESYS, POINTER TO BYTE is commonly
 * used as a universal memory pointer (like void*) and ADR() can return any
 * address that is freely assigned to any pointer type.
 *
 * IEC_Ptr<T> stores a void* internally and provides:
 * - Construction/assignment from any pointer type (cross-type OK)
 * - Construction/assignment from other IEC_Ptr<U> (cross-type OK)
 * - Dereference as T& / T*
 * - Index access p[n], (p + n * SIZEOF(T))^, and pointer arithmetic in bytes
 *   (CODESYS "Data Type: POINTER TO"), both in the bytes of the IEC type: the
 *   elements of an ARRAY OF INT are IECVar<INT_t>, apart by more than an
 *   INT_t, so the distance is that of the variable the address was taken of
 *   (detail::PtrStep)
 * - Conversion to integral types (for CODESYS-style address math)
 * - Comparison operators (same-type and cross-type)
 */

#pragma once

#include <cstdint>
#include <cstddef>
#include <type_traits>

#include "iec_fault.hpp"   // STRUCPP_HAS_EXCEPTIONS, IecFault, iec_runtime_fault
#if STRUCPP_HAS_EXCEPTIONS
#include <stdexcept>
#endif

namespace strucpp {

// Forward declare IECVar for arithmetic overloads
template<typename T> class IECVar;

template<size_t MaxLen> class IECString;
template<size_t MaxLen> class IECWString;

namespace detail {

// The distance between the Ts at the address of a U: of a wrapper of T
// (IECVar<T>, IECStringVar<N>) its own size, of an array its element's.
template<typename T, typename U>
constexpr size_t ptr_step_of(int);
template<typename T, typename U>
constexpr auto ptr_step_wrapped(int)
    -> typename std::enable_if<std::is_same<typename U::value_type, T>::value, size_t>::type { return sizeof(U); }
template<typename T, typename U>
constexpr size_t ptr_step_wrapped(long) { return sizeof(T); }
template<typename T, typename U>
constexpr auto ptr_step_array(int)
    -> decltype(sizeof(typename U::var_type)) { return ptr_step_of<T, typename U::var_type>(0); }
template<typename T, typename U>
constexpr size_t ptr_step_array(long) { return ptr_step_wrapped<T, U>(0); }
template<typename T, typename U>
constexpr size_t ptr_step_of(int) { return ptr_step_array<T, U>(0); }

// Kept beside the address where an array may wrap its elements: elementary
// types and strings. A structure, block or array is stored as it is.
template<typename T, bool Wrapped> struct PtrStepStore {
    void set_step(size_t) noexcept {}
    size_t step() const noexcept { return sizeof(T); }
};
template<typename T> struct PtrStepStore<T, true> {
    void set_step(size_t n) noexcept { step_ = n; }
    size_t step() const noexcept { return step_; }
private:
    size_t step_ = sizeof(T);
};
template<typename T> struct ptr_target_wrapped : std::integral_constant<bool, !std::is_class<T>::value> {};
template<size_t N> struct ptr_target_wrapped<IECString<N>> : std::true_type {};
template<size_t N> struct ptr_target_wrapped<IECWString<N>> : std::true_type {};
// SIZEOF(T): a string's characters and its terminator
template<typename T> struct ptr_iec_size { static constexpr size_t value() { return sizeof(T); } };
template<size_t N> struct ptr_iec_size<IECString<N>> { static constexpr size_t value() { return N + 1; } };
template<size_t N> struct ptr_iec_size<IECWString<N>> { static constexpr size_t value() { return (N + 1) * sizeof(char16_t); } };
template<typename T> using PtrStep = PtrStepStore<T, ptr_target_wrapped<T>::value>;

} // namespace detail

template<typename T>
class IEC_Ptr : private detail::PtrStep<T> {
    void* ptr_;
    template<typename U> void take_step() noexcept {
        if (detail::ptr_target_wrapped<T>::value)
            this->set_step(detail::ptr_step_of<T, typename std::remove_cv<U>::type>(0));
    }
    // the address n elements on
    void* offset(std::ptrdiff_t n) const noexcept {
        return static_cast<char*>(ptr_) + n * static_cast<std::ptrdiff_t>(this->step());
    }
    // the address n bytes on: whole elements, then the bytes inside one
    void* bytes_on(std::ptrdiff_t n) const noexcept {
        const std::ptrdiff_t size = static_cast<std::ptrdiff_t>(detail::ptr_iec_size<T>::value());
        return static_cast<char*>(offset(n / size)) + n % size;
    }
    IEC_Ptr moved(std::ptrdiff_t n) const noexcept {
        IEC_Ptr p = *this;
        p.ptr_ = bytes_on(n);
        return p;
    }
public:
    using element_type = T;

    // Constructors
    IEC_Ptr() noexcept : ptr_(nullptr) {}
    IEC_Ptr(std::nullptr_t) noexcept : ptr_(nullptr) {}

    // Construct from any raw pointer
    template<typename U>
    IEC_Ptr(U* p) noexcept : ptr_(const_cast<void*>(static_cast<const volatile void*>(p))) { take_step<U>(); }

    // Construct from another IEC_Ptr (cross-type)
    template<typename U>
    IEC_Ptr(IEC_Ptr<U> other) noexcept : ptr_(other.get_void()) {}

    // Construct from an integer address (e.g. __XWORD/ULINT from ADR()).
    // `IEC_XWORD` implicitly converts to its underlying integer, which
    // converts to uintptr_t here — the typed pointer round-trips the address.
    explicit IEC_Ptr(std::uintptr_t addr) noexcept
        : ptr_(reinterpret_cast<void*>(addr)) {}

    // Assignment from any raw pointer
    template<typename U>
    IEC_Ptr& operator=(U* p) noexcept {
        ptr_ = const_cast<void*>(static_cast<const volatile void*>(p));
        take_step<U>();
        return *this;
    }

    // Assignment from another IEC_Ptr (cross-type)
    template<typename U>
    IEC_Ptr& operator=(IEC_Ptr<U> other) noexcept {
        ptr_ = other.get_void();
        take_step<T>();
        return *this;
    }

    IEC_Ptr& operator=(std::nullptr_t) noexcept {
        ptr_ = nullptr;
        return *this;
    }

    // Assignment from an integer address (e.g. `ptr := _TMP` where the temp is
    // __XWORD/ULINT from ADR()). The address is reinterpreted to the typed
    // pointer; the source integer carries a pointer-width value.
    IEC_Ptr& operator=(std::uintptr_t addr) noexcept {
        ptr_ = reinterpret_cast<void*>(addr);
        take_step<T>();
        return *this;
    }

    // Null-fault helper: a dereference of an unassigned (NULL) POINTER TO
    // raises a clean fault instead of an undefined access — throw on exception
    // targets (the runtime catches it and stops just the faulting task), or
    // iec_runtime_fault(IecFault::NullReference) on -fno-exceptions MCU targets
    // (where there is no MMU to trap a null deref, so the unchecked access would
    // silently read/write address 0). Mirrors REF_TO's NullReferenceException.
    void __fault_if_null() const {
        if (!ptr_) {
#if STRUCPP_HAS_EXCEPTIONS
            throw std::runtime_error("Null pointer dereference");
#else
            iec_runtime_fault(IecFault::NullReference);
#endif
        }
    }

    // Dereference (null-checked)
    T& operator*() const { __fault_if_null(); return *static_cast<T*>(ptr_); }
    T* operator->() const { __fault_if_null(); return static_cast<T*>(ptr_); }

    // Subscript (pointer[n]) — null-checked base (the offset itself is
    // unbounded raw pointer arithmetic, as in C).
    T& operator[](std::ptrdiff_t n) const {
        __fault_if_null();
        return *static_cast<T*>(offset(n));
    }

    // Bounds-checked accessor used by codegen's subscript path. A POINTER TO has
    // no bounds metadata, so this matches operator[]: null-checked base with
    // unbounded raw pointer arithmetic (as in C).
    T& at(std::ptrdiff_t n) const {
        __fault_if_null();
        return *static_cast<T*>(offset(n));
    }

    // Raw access
    T* get() const noexcept { return static_cast<T*>(ptr_); }
    void* get_void() const noexcept { return ptr_; }

    // Pointer arithmetic (in bytes of the IEC type)
    // Use templates to directly match any arithmetic type, avoiding
    // ambiguity with the integral conversion operator.
    template<typename N, std::enable_if_t<std::is_arithmetic<N>::value, int> = 0>
    IEC_Ptr operator+(N n) const noexcept {
        return moved(static_cast<std::ptrdiff_t>(n));
    }

    template<typename N, std::enable_if_t<std::is_arithmetic<N>::value, int> = 0>
    IEC_Ptr operator-(N n) const noexcept {
        return moved(-static_cast<std::ptrdiff_t>(n));
    }

    // Arithmetic with IECVar-wrapped types (unwrap the value)
    template<typename U>
    IEC_Ptr operator+(const IECVar<U>& n) const noexcept {
        return moved(static_cast<std::ptrdiff_t>(n.get()));
    }

    template<typename U>
    IEC_Ptr operator-(const IECVar<U>& n) const noexcept {
        return moved(-static_cast<std::ptrdiff_t>(n.get()));
    }

    template<typename N, std::enable_if_t<std::is_arithmetic<N>::value, int> = 0>
    IEC_Ptr& operator+=(N n) noexcept {
        ptr_ = bytes_on(static_cast<std::ptrdiff_t>(n));
        return *this;
    }

    template<typename N, std::enable_if_t<std::is_arithmetic<N>::value, int> = 0>
    IEC_Ptr& operator-=(N n) noexcept {
        ptr_ = bytes_on(-static_cast<std::ptrdiff_t>(n));
        return *this;
    }

    // Pre/post increment/decrement
    IEC_Ptr& operator++() noexcept {
        ptr_ = offset(1);
        return *this;
    }

    IEC_Ptr operator++(int) noexcept {
        IEC_Ptr tmp = *this;
        ptr_ = offset(1);
        return tmp;
    }

    IEC_Ptr& operator--() noexcept {
        ptr_ = offset(-1);
        return *this;
    }

    IEC_Ptr operator--(int) noexcept {
        IEC_Ptr tmp = *this;
        ptr_ = offset(-1);
        return tmp;
    }

    // Conversion to integral types (for CODESYS pointer-to-DWORD patterns)
    // This enables: DWORD_VAR := PT; (store address as integer)
    // Must NOT be implicit to avoid ambiguity with operator+ etc.
    // Use to_addr() for explicit conversion instead.
    uintptr_t to_addr() const noexcept {
        return reinterpret_cast<uintptr_t>(ptr_);
    }

    // Conversion to bool (for null checks)
    explicit operator bool() const noexcept { return ptr_ != nullptr; }

    // Same-type comparison
    bool operator==(IEC_Ptr other) const noexcept { return ptr_ == other.ptr_; }
    bool operator!=(IEC_Ptr other) const noexcept { return ptr_ != other.ptr_; }
    bool operator<(IEC_Ptr other) const noexcept { return ptr_ < other.ptr_; }
    bool operator>(IEC_Ptr other) const noexcept { return ptr_ > other.ptr_; }
    bool operator<=(IEC_Ptr other) const noexcept { return ptr_ <= other.ptr_; }
    bool operator>=(IEC_Ptr other) const noexcept { return ptr_ >= other.ptr_; }

    // Cross-type IEC_Ptr comparison
    template<typename U>
    bool operator==(IEC_Ptr<U> other) const noexcept { return ptr_ == other.get_void(); }
    template<typename U>
    bool operator!=(IEC_Ptr<U> other) const noexcept { return ptr_ != other.get_void(); }
    template<typename U>
    bool operator<(IEC_Ptr<U> other) const noexcept { return ptr_ < other.get_void(); }
    template<typename U>
    bool operator>(IEC_Ptr<U> other) const noexcept { return ptr_ > other.get_void(); }
    template<typename U>
    bool operator<=(IEC_Ptr<U> other) const noexcept { return ptr_ <= other.get_void(); }
    template<typename U>
    bool operator>=(IEC_Ptr<U> other) const noexcept { return ptr_ >= other.get_void(); }

    // Comparison with nullptr
    bool operator==(std::nullptr_t) const noexcept { return ptr_ == nullptr; }
    bool operator!=(std::nullptr_t) const noexcept { return ptr_ != nullptr; }

    // Comparison with IECVar<integer> (for CODESYS: PT < DWORD_END)
    template<typename U, std::enable_if_t<std::is_integral<U>::value, int> = 0>
    bool operator<(IECVar<U> other) const noexcept {
        return reinterpret_cast<uintptr_t>(ptr_) < static_cast<uintptr_t>(other.get());
    }
    template<typename U, std::enable_if_t<std::is_integral<U>::value, int> = 0>
    bool operator>(IECVar<U> other) const noexcept {
        return reinterpret_cast<uintptr_t>(ptr_) > static_cast<uintptr_t>(other.get());
    }
    template<typename U, std::enable_if_t<std::is_integral<U>::value, int> = 0>
    bool operator<=(IECVar<U> other) const noexcept {
        return reinterpret_cast<uintptr_t>(ptr_) <= static_cast<uintptr_t>(other.get());
    }
    template<typename U, std::enable_if_t<std::is_integral<U>::value, int> = 0>
    bool operator>=(IECVar<U> other) const noexcept {
        return reinterpret_cast<uintptr_t>(ptr_) >= static_cast<uintptr_t>(other.get());
    }
    template<typename U, std::enable_if_t<std::is_integral<U>::value, int> = 0>
    bool operator==(IECVar<U> other) const noexcept {
        return reinterpret_cast<uintptr_t>(ptr_) == static_cast<uintptr_t>(other.get());
    }
    template<typename U, std::enable_if_t<std::is_integral<U>::value, int> = 0>
    bool operator!=(IECVar<U> other) const noexcept {
        return reinterpret_cast<uintptr_t>(ptr_) != static_cast<uintptr_t>(other.get());
    }
};

// Reverse comparison: nullptr == IEC_Ptr
template<typename T>
bool operator==(std::nullptr_t, IEC_Ptr<T> p) noexcept { return p == nullptr; }
template<typename T>
bool operator!=(std::nullptr_t, IEC_Ptr<T> p) noexcept { return p != nullptr; }

// Arithmetic: n + ptr (reverse order)
template<typename T>
IEC_Ptr<T> operator+(std::ptrdiff_t n, IEC_Ptr<T> p) noexcept { return p + n; }

} // namespace strucpp
